import { AsyncLocalStorage } from "node:async_hooks";
import { and, eq, gt, gte, inArray, isNotNull, like, sql } from "drizzle-orm";
import type { Db } from "~/lib/db/client.server";
import { account, emailChanges, profiles, user, verification } from "~/lib/db/schema";

export type LoginMethod = "email_link" | "email_code" | "google" | "passkey" | "unknown";
type EmailProof = { email: string; issuedAt: Date };
export type VerifiedLogin = { method: Exclude<LoginMethod, "unknown">; at: Date | null; credentialId?: string; backedUp?: boolean; googleSubject?: string; googleStartedAt?: Date; sourceSessionId?: string; emailProof?: EmailProof };
const verified = new WeakMap<object, VerifiedLogin>();
export const passkeyChallenges = new WeakMap<object, { userId: string; sessionId?: string; createdAt: Date }>();
export const internalLogin = new AsyncLocalStorage<VerifiedLogin & { userId: string }>();
export const verifiedEmailLogin = new AsyncLocalStorage<{ method: "email_link" | "email_code"; sourceSessionId?: string; fresh: boolean }>();
export const magicLinkReauthenticationIdentifier = (tokenHash: string) => `magic-link-reauthentication:${tokenHash}`;
export const markVerifiedLogin = (context: object, login: VerifiedLogin) => verified.set(context, login);
export function verifiedLogin(context: object | undefined, userId: string): VerifiedLogin | undefined {
  const issued = internalLogin.getStore();
  return issued?.userId === userId ? issued : context ? verified.get(context) : undefined;
}

export const LOGIN_METHOD_FRESH_MS = 10 * 60 * 1000;
export const GOOGLE_CLOCK_SKEW_MS = 60_000;
export const protectedLogin = (profile: { passkeyOnly: boolean }) => profile.passkeyOnly;
export const hasBackupPasskeys = (keys: { backedUp: boolean }[]) => keys.length >= 2 || keys.some(key => key.backedUp);

export function freshLoginMethod(session: { reauthenticationMethod: string | null; reauthenticatedAt: Date | null } | undefined, now = new Date(), windowMs = LOGIN_METHOD_FRESH_MS) {
  if (!(session?.reauthenticatedAt instanceof Date)) return null;
  const age = now.getTime() - session.reauthenticatedAt.getTime();
  return age >= 0 && age <= windowMs ? session.reauthenticationMethod : null;
}

export async function linkedGoogle(db: Db, userId: string, subject?: string) {
  const [linked] = await db.select({ id: account.id }).from(account).where(and(eq(account.userId, userId), eq(account.providerId, "google"), subject === undefined ? undefined : eq(account.accountId, subject))).limit(1);
  return !!linked;
}

export async function passkeyOnlyAddress(db: Db, email: string) {
  const [member] = await db.select({ enabled: profiles.passkeyOnly }).from(user).innerJoin(profiles, eq(user.id, profiles.userId)).where(eq(user.email, email));
  return member?.enabled === true;
}

// Better Auth stores the email beside the token hash. Delete its bound browser,
// return, reauthentication and code data by that hash as well.
export async function invalidateEmailLogins(db: Db, email: string) {
  const candidates = await db.select({ id: verification.id, value: verification.value })
    .from(verification).where(like(verification.identifier, "magic-link:%"));
  const address = email.toLowerCase();
  const ids = candidates.filter(row => loginEmail(row.value) === address).map(row => row.id);
  if (!ids.length) return;
  const links = await db.delete(verification).where(inArray(verification.id, ids)).returning({ identifier: verification.identifier });
  const hashes = links.map(row => row.identifier.slice("magic-link:".length));
  if (!hashes.length) return;
  const mappings = await db.select({ value: verification.value }).from(verification).where(inArray(verification.identifier, hashes.map(hash => `magic-link-code-link:${hash}`)));
  await db.delete(verification).where(inArray(verification.identifier, [
    ...hashes.flatMap(hash => ["magic-link-browser", "magic-link-next", "magic-link-invite", "magic-link-code-link"].map(prefix => `${prefix}:${hash}`)),
    ...hashes.map(magicLinkReauthenticationIdentifier),
    ...mappings.map(row => `magic-link-code:${row.value}`),
  ]));
}

export function loginEmail(value: string) {
  try {
    const record = JSON.parse(value) as { email?: unknown } | null;
    return typeof record?.email === "string" ? record.email.toLowerCase() : null;
  } catch { return null; }
}

export async function emailLoginIsCurrent(db: Db, userId: string, proof: EmailProof | undefined) {
  if (!proof) return false;
  const [current] = await db.select({ email: user.email }).from(user).where(eq(user.id, userId));
  if (current?.email.toLowerCase() !== proof.email) return false;
  // A timestamp collision must not let a pre-change proof cross the boundary.
  const [change] = await db.select({ id: emailChanges.id }).from(emailChanges)
    .where(and(eq(emailChanges.userId, userId), gte(emailChanges.changedAt, proof.issuedAt))).limit(1);
  return !change;
}

export function oauthCodeBinding(value: string) {
  try {
    const record = JSON.parse(value) as { type?: string; userId?: unknown; sessionId?: unknown; query?: { client_id?: unknown } } | null;
    if (record?.type === "authorization_code" && typeof record.userId === "string" && typeof record.sessionId === "string") {
      return { userId: record.userId, sessionId: record.sessionId, clientId: record.query?.client_id };
    }
  } catch { /* Other verification rows can contain plain text. */ }
}

export async function googleLoginReassigned(db: Db, userId: string, since: Date | undefined) {
  if (!since) return false;
  const [change] = await db.select({ id: emailChanges.id }).from(emailChanges)
    .where(and(eq(emailChanges.userId, userId), isNotNull(emailChanges.reason), gte(emailChanges.changedAt, since))).limit(1);
  return !!change;
}

export const emailChangeIdentifier = (userId: string) => `email-change:${userId}`;

export async function invalidatePendingEmailChange(db: Db, userId: string) {
  await db.delete(verification).where(eq(verification.id, emailChangeIdentifier(userId)));
}

export async function invalidateMemberLoginChallenges(db: Db, userId: string) {
  await invalidatePendingEmailChange(db, userId);
  const id = JSON.stringify(userId);
  await db.delete(verification).where(sql`(
    strpos(${verification.value}, ${'"type":"authentication"'}) > 0
    and strpos(${verification.value}, ${`"userData":{"id":${id}}`}) > 0
  ) or (
    strpos(${verification.value}, ${`"reauthUserId":${id}`}) > 0
    or (strpos(${verification.value}, ${'"type":"authorization_code"'}) > 0 and strpos(${verification.value}, ${`"userId":${id}`}) > 0)
    or (strpos(${verification.value}, ${'"encryptedSessionToken":'}) > 0 and strpos(${verification.value}, ${`"userId":${id}`}) > 0)
  )`);
}

const passkeyRevocationId = (userId: string) => `passkey-revocation:${userId}`;

export async function recordPasskeyRevocation(db: Db, userId: string, at: Date) {
  // Discoverable passkey challenges have no member until an assertion identifies
  // the credential. Keep the cutoff longer than the plugin's five-minute challenge TTL.
  const id = passkeyRevocationId(userId);
  const times = { createdAt: at, updatedAt: at, expiresAt: new Date(at.getTime() + 15 * 60_000) };
  await db.insert(verification).values({ id, identifier: id, value: JSON.stringify(userId), ...times })
    .onConflictDoUpdate({ target: verification.id, set: times });
}

export async function passkeyChallengeRevoked(db: Db, userId: string, createdAt: Date) {
  const [row] = await db.select({ id: verification.id }).from(verification)
    .where(and(eq(verification.id, passkeyRevocationId(userId)), gt(verification.expiresAt, new Date()), gte(verification.createdAt, createdAt)));
  return !!row;
}
