import { createHmac, hkdfSync, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { and, eq, ne } from "drizzle-orm";
import type { Db, Tx } from "~/lib/db/client.server";
import { emailChanges, profiles, session, user, verification } from "~/lib/db/schema";
import { isDeletedIdentity } from "~/lib/deleted-member";
import { parseEmail } from "~/lib/email";
import { enqueue } from "~/lib/jobs/queue.server";
import { SEND_EMAIL_CHANGE_NOTICE_JOB } from "~/lib/jobs/mail-kinds";
import { getMailer, mailDecoyTo, type Mailer } from "~/lib/mail/mail.server";
import { memberMailLocale } from "~/lib/mail/magic-link.server";
import { isOperatorEmail } from "~/lib/operators.server";
import { hitRateLimit, peekRateLimit } from "~/lib/rate-limit.server";
import { DAY_MS, RETENTION } from "~/lib/retention";
import { lockSigningMember, SigningError } from "~/lib/signing.server";
import { currentPushId, stopPush } from "~/lib/push/subscriptions.server";
import { isSuspendedDeletedAddress } from "~/lib/suspended-email.server";
import { m } from "~/paraglide/messages.js";
import { lockEmailAddresses } from "./email-address.server";
import { requireLoginReauthentication } from "./login-reauthentication.server";
import { emailChangeIdentifier, invalidateEmailLogins, invalidatePendingEmailChange, LOGIN_METHOD_FRESH_MS } from "./login-method.server";
import { authSecret } from "./secret.server";

type Pending = { nonce: string; email: string; previousEmail: string; sessionId: string; failures: number; suppressed: boolean };
type MemberSession = { userId: string; sessionId?: string };
type Result = { kind: "ok" | "operator" | "suspended" | "invalid" | "same" | "taken" | "unavailable" | "expired" | "wrong" | "limited" | "send_failed" };
const daySeconds = DAY_MS / 1000;
const failures = (userId: string) => ({ key: `email-change:failure:${userId}`, limit: 20, windowSeconds: daySeconds });

export const previousEmailHash = (email: string) => createHmac("sha256", authSecret()).update(`previous-email:${email.trim().toLowerCase()}`).digest("hex");
const recipientRateHash = (address: string) => createHmac("sha256", authSecret()).update(`email-change-recipient:${address}`).digest("hex");

function codeFor(nonce: string) {
  const key = Buffer.from(hkdfSync("sha256", authSecret(), "", "tomola email change code v1", 32));
  // The acceptance range is an exact multiple of the number of possible codes.
  for (let counter = 0; ; counter++) {
    const value = createHmac("sha256", key).update(`${nonce}:${counter}`).digest().readUInt32BE();
    if (value < 4_294_000_000) return (value % 1_000_000).toString().padStart(6, "0");
  }
}

function codeMatches(nonce: string, input: string) {
  const digits = input.length <= 64 ? input.replace(/[\s-]/g, "") : "";
  return /^\d{6}$/.test(digits) && timingSafeEqual(Buffer.from(digits), Buffer.from(codeFor(nonce)));
}

async function pendingChange(db: Db, userId: string) {
  const [row] = await db.select().from(verification).where(eq(verification.id, emailChangeIdentifier(userId)));
  return row ? { row, challenge: JSON.parse(row.value) as Pending } : null;
}

export async function pendingEmailAddress(db: Db, input: MemberSession, email: string) {
  const pending = await pendingChange(db, input.userId);
  return pending?.challenge.sessionId === input.sessionId && pending?.challenge.previousEmail === email
    && pending.row.expiresAt > new Date() ? pending.challenge.email : null;
}

async function lockEmailChangeMember(tx: Tx, { userId, sessionId }: MemberSession) {
  await lockSigningMember(tx, userId);
  const [profile] = await tx.select().from(profiles).where(eq(profiles.userId, userId)).for("update");
  if (!profile) throw new SigningError("not_a_member");
  if (sessionId) await tx.select({ id: session.id }).from(session)
    .where(and(eq(session.id, sessionId), eq(session.userId, userId))).for("update");
  const now = new Date();
  const { email } = await requireLoginReauthentication(tx, userId, sessionId, "account", now);
  const blocked = isOperatorEmail(email) ? "operator" : profile.suspendedUntil && profile.suspendedUntil > now ? "suspended" : null;
  return { now, email, profile, blocked } as const;
}

async function addressTaken(db: Db, email: string) {
  const [owner] = await db.select({ id: user.id }).from(user).where(eq(user.email, email));
  return !!owner;
}

export async function sendEmailChange(db: Db, input: MemberSession & { email: string; resend?: boolean }, mailer: () => Mailer = getMailer): Promise<Result> {
  const result = await db.transaction(async tx => {
    const member = await lockEmailChangeMember(tx, input);
    if (member.blocked) return { kind: member.blocked } as const;
    const { now } = member;
    if (!(await hitRateLimit(tx, { key: `email-change:send:${input.userId}`, limit: 10, windowSeconds: daySeconds, now })).allowed) return { kind: "limited" } as const;
    const previous = input.resend ? await pendingChange(tx, input.userId) : null;
    const rawAddress = previous && previous.challenge.sessionId === input.sessionId && previous.challenge.previousEmail === member.email
      ? previous.challenge.email : input.email;
    const address = parseEmail(rawAddress);
    if (!address) return { kind: isDeletedIdentity(undefined, rawAddress) ? "unavailable" : "invalid" } as const;
    if (!(await hitRateLimit(tx, { key: `email-change:recipient:${recipientRateHash(address)}`, limit: 3, windowSeconds: 3600, now })).allowed) return { kind: "limited" } as const;
    if (address === member.email) return { kind: "same" } as const;
    if (isOperatorEmail(address)) return { kind: "unavailable" } as const;
    if (await addressTaken(tx, address)) return { kind: "taken" } as const;
    const held = await isSuspendedDeletedAddress(tx, address, now);
    const nonce = randomUUID();
    const id = emailChangeIdentifier(input.userId);
    const pending: Pending = { nonce, email: address, previousEmail: member.email, sessionId: input.sessionId!, failures: 0, suppressed: held };
    const values = { value: JSON.stringify(pending), expiresAt: new Date(now.getTime() + LOGIN_METHOD_FRESH_MS), createdAt: now, updatedAt: now };
    await tx.insert(verification).values({ id, identifier: id, ...values }).onConflictDoUpdate({ target: verification.id, set: values });
    return { kind: "send", pending, held, locale: memberMailLocale(member.profile.uiLocale, member.profile.homeArea) } as const;
  });
  if (result.kind !== "send") return result;
  try {
    const { pending, held, locale } = result;
    const to = held ? mailDecoyTo() : pending.email;
    if (!to) throw new Error("MAIL_DECOY_TO is not set");
    const code = held ? randomInt(1_000_000).toString().padStart(6, "0") : codeFor(pending.nonce);
    await mailer().send({ to, locale, sensitive: true, subject: m.email_change_code_subject({}, { locale }),
      text: m.email_change_code_body({ code: `${code.slice(0, 3)} ${code.slice(3)}`, minutes: LOGIN_METHOD_FRESH_MS / 60_000 }, { locale }) });
    return { kind: "ok" };
  } catch {
    await db.transaction(async tx => {
      // Match the failed request by nonce, even when confirmation updated its failure count.
      const id = emailChangeIdentifier(input.userId);
      const [row] = await tx.select({ value: verification.value }).from(verification).where(eq(verification.id, id)).for("update");
      if (row && (JSON.parse(row.value) as Pending).nonce === result.pending.nonce) await invalidatePendingEmailChange(tx, input.userId);
    });
    return { kind: "send_failed" };
  }
}

export async function cancelEmailChange(db: Db, input: MemberSession) {
  return db.transaction(async tx => {
    const member = await lockEmailChangeMember(tx, input);
    const pending = await pendingChange(tx, input.userId);
    if (!member.blocked && pending?.challenge.sessionId === input.sessionId) await invalidatePendingEmailChange(tx, input.userId);
  });
}

export async function confirmEmailChange(db: Db, input: MemberSession & { code: string; push: unknown }): Promise<Result> {
  return db.transaction(async tx => {
    const member = await lockEmailChangeMember(tx, input);
    if (member.blocked) return { kind: member.blocked };
    const pending = await pendingChange(tx, input.userId);
    if (!pending || pending.challenge.previousEmail !== member.email || pending.challenge.sessionId !== input.sessionId || pending.row.expiresAt <= member.now) return { kind: "expired" };
    const { row, challenge } = pending;
    const aggregate = failures(input.userId);
    if (challenge.failures >= 5 || !(await peekRateLimit(tx, aggregate, member.now)).allowed) return { kind: "limited" };
    if (challenge.suppressed || !codeMatches(challenge.nonce, input.code)) {
      await hitRateLimit(tx, { ...aggregate, now: member.now });
      await tx.update(verification).set({ value: JSON.stringify({ ...challenge, failures: challenge.failures + 1 }) }).where(eq(verification.id, row.id));
      return { kind: "wrong" };
    }

    await lockEmailAddresses(tx, [member.email, challenge.email]);
    // Waits on another address owner may have outlasted the confirmation window.
    const now = new Date();
    await requireLoginReauthentication(tx, input.userId, input.sessionId, "account", now);
    if (row.expiresAt <= now) return { kind: "expired" };
    if (isOperatorEmail(member.email)) return { kind: "operator" };
    if (isDeletedIdentity(undefined, challenge.email) || isOperatorEmail(challenge.email) || await isSuspendedDeletedAddress(tx, challenge.email, now)) return { kind: "unavailable" };
    if (await addressTaken(tx, challenge.email)) return { kind: "taken" };
    if (!await writeEmailChange(tx, input.userId, member.email, challenge.email, now)) return { kind: "taken" };

    await invalidatePendingEmailChange(tx, input.userId);
    await invalidateEmailLogins(tx, member.email);
    await invalidateEmailLogins(tx, challenge.email);
    const keepPush = await currentPushId(tx, input.userId, input.push);
    await stopPush(tx, input.userId, null, "other_sessions_revoked", keepPush ?? undefined);
    await tx.delete(session).where(and(eq(session.userId, input.userId), ne(session.id, input.sessionId!)));
    await queueEmailChangeNotice(tx, { to: member.email, at: now, locale: memberMailLocale(member.profile.uiLocale, member.profile.homeArea), kind: "member" });
    return { kind: "ok" };
  });
}

export async function writeEmailChange(tx: Tx, userId: string, previous: string, email: string, changedAt: Date,
  audit?: { operatorId: string; reason: string; identityVerification: string },
) {
  try {
    // Catch uniqueness errors outside the savepoint, leaving the outer transaction usable.
    await tx.transaction(savepoint => savepoint.update(user).set({ email, emailVerified: true }).where(eq(user.id, userId)));
  } catch (error) {
    const cause = error instanceof Error ? error.cause ?? error : error;
    if ((cause as { code?: string; constraint?: string })?.code === "23505" && (cause as { constraint?: string }).constraint === "user_email_unique") return false;
    throw error;
  }
  await tx.insert(emailChanges).values({
    id: randomUUID(), userId, previousEmailHash: previousEmailHash(previous), changedAt,
    expiresAt: new Date(changedAt.getTime() + RETENTION.previousEmailHashDays * DAY_MS), ...audit,
  });
  return true;
}

export async function queueEmailChangeNotice(tx: Tx, input: { to: string; at: Date; locale: string; kind: "member" }) {
  await enqueue(tx, SEND_EMAIL_CHANGE_NOTICE_JOB,
    { to: input.to, at: input.at.toISOString(), locale: input.locale, kind: input.kind }, { runAt: input.at });
}
