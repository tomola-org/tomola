import { redirect } from "react-router";
import { eq } from "drizzle-orm";
import type { Db, Tx } from "~/lib/db/client.server";
import { profiles, user } from "~/lib/db/schema";
import { safeLocalPath } from "~/lib/display-lang.server";
import { operatorOnlyInvitations } from "~/lib/invitation-permissions.server";
import { REAUTH_RETURN_PARAM } from "~/lib/notice-params";
import { bindAuthToDatabase, getAuth, type Auth } from "./auth.server";
import { collectSessionCookies } from "./session-cookies.server";
import { reauthenticationPath, type Reauthentication } from "~/lib/reauth";
import type { MetadataSources } from "~/lib/mcp/cimd-cache.server";

export const CREDENTIAL_FRESH_MS = 24 * 3600_000;
export function reauthenticationUrl(returnTo: string, reauth?: Reauthentication): string {
  return reauthenticationPath(safeLocalPath(returnTo), reauth);
}

export function reauthenticationCancelPath(next: string, mode: Reauthentication): string {
  const local = safeLocalPath(next);
  const url = new URL(local, "https://return.invalid");
  // An operator-only destination would immediately reopen the verification screen.
  if (mode === "operator" && /^\/(?:admin|mod)(?:\/|$)/i.test(url.pathname)) return "/";
  if (mode === "operator" && /^\/invites\/(?:new|bulk|shared)\/?$/i.test(url.pathname) && operatorOnlyInvitations()) return "/";
  // The ordinary invitation page needs no verification, so go back to the first tab.
  if (mode === "operator" && /^\/invites\/(?:bulk|shared)\/?$/i.test(url.pathname)) return "/invites/new";
  if (mode === "operator" && /^\/t\/\d+\/edit\/?$/i.test(url.pathname)) return url.pathname.replace(/\/edit\/?$/i, "");
  if (!url.searchParams.has(REAUTH_RETURN_PARAM)) return local;
  url.searchParams.delete(REAUTH_RETURN_PARAM);
  return url.pathname + url.search + url.hash;
}

// Whether a session was created (by a login) recently enough to add or confirm
// credentials. A missing or unparsable creation time is not fresh.
export function isCredentialSessionFresh(createdAt: unknown, now = Date.now()): boolean {
  const created = createdAt instanceof Date || typeof createdAt === "string" || typeof createdAt === "number" ? new Date(createdAt).getTime() : NaN;
  return Number.isFinite(created) && created >= now - CREDENTIAL_FRESH_MS;
}

// Take the member and profile locks in the same order as complete revocation.
// Read the session inside both locks before issuing a credential.
export async function withCredentialSession<T>(db: Db, userId: string, request: Request, returnTo: string, run: (tx: Tx, auth: Auth) => Promise<T>, metadataSources?: MetadataSources): Promise<T> {
  return db.transaction(async tx => {
    await tx.select({ id: user.id }).from(user).where(eq(user.id, userId)).for("no key update");
    const [member] = await tx.select({ id: profiles.userId }).from(profiles).where(eq(profiles.userId, userId)).for("update");
    if (!member) throw redirect("/onboarding");
    const auth = bindAuthToDatabase(await getAuth(), tx, metadataSources);
    const { response: current, headers } = await auth.api.getSession({ headers: request.headers, returnHeaders: true });
    collectSessionCookies(headers);
    if (!current || current.user.id !== userId || !isCredentialSessionFresh(current.session.createdAt)) throw redirect(reauthenticationUrl(returnTo));
    return run(tx, auth);
  });
}
