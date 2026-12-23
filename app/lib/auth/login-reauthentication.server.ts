import { and, eq, gt } from "drizzle-orm";
import type { Db } from "~/lib/db/client.server";
import { profiles, session, user } from "~/lib/db/schema";
import { SigningError } from "~/lib/signing-error.server";
import { DAY_MS, RETENTION } from "~/lib/retention";
import { isOperatorEmail } from "~/lib/operators.server";
import { googleLoginConfig } from "./google-config.server";
import { freshLoginMethod, linkedGoogle, protectedLogin } from "./login-method.server";

type RequiredMethod = "remaining" | "passkey" | "account";

// Only the live session lookup can supply this server-side value.
const verifiedUser = Symbol("verified session owner");
export type SessionEvidence = Awaited<ReturnType<typeof readSessionEvidence>>;

export async function readSessionEvidence(db: Db, userId: string, sessionId: string | undefined, now = new Date()) {
  if (!sessionId) return null;
  const [row] = await db.select({ reauthenticatedAt: session.reauthenticatedAt, reauthenticationMethod: session.reauthenticationMethod, email: user.email, passkeyOnly: profiles.passkeyOnly }).from(session)
    .innerJoin(user, eq(user.id, session.userId)).innerJoin(profiles, eq(profiles.userId, user.id))
    .where(and(eq(session.id, sessionId), eq(session.userId, userId), gt(session.expiresAt, now), gt(session.createdAt, new Date(now.getTime() - RETENTION.sessionAbsoluteDays * DAY_MS))));
  return row ? { ...row, [verifiedUser]: userId } : null;
}

export function hasOperatorAccess(userId: string, row: SessionEvidence, env: Record<string, string | undefined> = process.env, now = new Date()) {
  if (!row || row[verifiedUser] !== userId || !isOperatorEmail(row.email, env)) return false;
  const method = freshLoginMethod(row, now, DAY_MS);
  return method === "passkey" || method === "google";
}

export async function loginReauthentication(db: Db, userId: string, sessionId: string | undefined, required?: RequiredMethod, now = new Date()) {
  return checkLoginReauthentication(db, await readSessionEvidence(db, userId, sessionId, now), required, now);
}

export async function checkLoginReauthentication(db: Db, row: SessionEvidence, required?: RequiredMethod, now = new Date()) {
  if (!row) return null;
  const method = freshLoginMethod(row, now);
  if (protectedLogin(row) || required === "passkey") return method === "passkey" ? row : null;
  if (method === "passkey") return required === "remaining" ? null : row;
  if (method === "email_code" || method === "email_link") return row.email && (required === "account" || !isOperatorEmail(row.email)) ? row : null;
  if (method === "google" && googleLoginConfig() && await linkedGoogle(db, row[verifiedUser])) return row;
  return null;
}

// Mutations check this while holding the member lock, so logout, rotation and
// changes to the available sign-in methods are evaluated against the live row.
export async function requireLoginReauthentication(db: Db, userId: string, sessionId: string | undefined, required?: RequiredMethod, now?: Date) {
  const row = await loginReauthentication(db, userId, sessionId, required, now);
  if (!row) throw new SigningError(required === "remaining" ? "remaining_login_required" : "SESSION_NOT_FRESH");
  return { at: row.reauthenticatedAt!, email: row.email };
}
