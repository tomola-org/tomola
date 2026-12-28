import { isDeletedIdentity } from "../deleted-member";
import { trialParticipationRequired } from "~/lib/notice-sources.server";
import { needsTrialConsent } from "~/lib/trial-consent.server";
import { data, redirect } from "react-router";
import { getDb, type Db } from "~/lib/db/client.server";
import { getActiveMember, getWriter } from "~/lib/members.server";
import type { Profile } from "~/lib/profiles.server";
import { ensureOperatorRow, getModScope, isModerator, type ModScope } from "~/lib/roles.server";
import { isOperatorEmail } from "~/lib/operators.server";
import { checkLoginReauthentication, hasOperatorAccess, readSessionEvidence } from "./login-reauthentication.server";
import { getAuth } from "./auth.server";
import { isCredentialSessionFresh } from "./credential-session.server";
import { safeLocalPath } from "~/lib/display-lang.server";
import { collectSessionCookies } from "./session-cookies.server";
import { hitBrowserReadLimit, hitPublicReadLimit, rateLimitHeaders } from "~/lib/rate-limit.server";
import { publicReading } from "~/lib/public-reading.server";
import { readerLoginHref } from "~/lib/public-reading";
import { setMarkdownMember } from "~/lib/markdown-budget.server";
import { parseIdOrNull } from "~/lib/params.server";
import { REAUTH_RETURN_PARAM } from "~/lib/notice-params";
import { reauthenticationPath } from "~/lib/reauth";

export type SessionUser = { id: string; email: string; name: string };

// Creation time of the session that authenticated each request, for the
// credential-freshness check below (kept out of SessionUser so it is never serialized).
const sessionCreatedAt = new WeakMap<Request, unknown>();
const sessionIds = new WeakMap<Request, string>();

async function getSessionUserImplementation(request: Request): Promise<SessionUser | null> {
  const auth = await getAuth();
  // Attach session-refresh and invalid-cookie deletion Set-Cookie headers to the response via root middleware (session-cookies.server.ts).
  const { headers, response: session } = await auth.api.getSession({
    headers: request.headers, returnHeaders: true,
    ...(isDraftPreviewRead(request) ? { query: { disableRefresh: true } } : {}),
  });
  collectSessionCookies(headers);
  if (!session || isDeletedIdentity(session.user.id, session.user.email)) return null;
  sessionCreatedAt.set(request, session.session?.createdAt);
  if (session.session?.id) sessionIds.set(request, session.session.id);
  return { id: session.user.id, email: session.user.email, name: session.user.name };
}

export async function requireUser(request: Request): Promise<SessionUser> {
  const user = await getSessionUser(request);
  if (!user) {
    const url = documentUrl(request);
    const preserve = (request.method === "GET" || request.method === "HEAD") && url.pathname !== "/";
    throw redirect(preserve ? readerLoginHref(url.pathname, url.search) : "/login");
  }
  return user;
}

type Member = { user: SessionUser; profile: Profile; db: Db };
export type Reader = Member | { db: Db; user?: never; profile?: never };

// Browser account controls, draft and proposal review, and suspension and appeals.
const memberControlPaths = [
  /^\/settings(?:\/(?:chat|connections|delete-account|email|media|moderation|stances|tokens))?\/?$/i,
  /^\/(?:mcp\/consent|suspended)\/?$/i,
  /^\/drafts\/autosave\/?$/i, // The draft editor verifies that its saved draft still exists.
];
const numericMemberControlPaths = [
  /^\/drafts\/([1-9]\d*)(?:\/preview)?\/?$/i,
  /^\/(?:appeal|mcp\/entry-edits)\/([1-9]\d*)\/?$/i,
  /^\/mcp\/entries\/([1-9]\d*)\/delete\/?$/i,
];

function isMemberControlPath(pathname: string): boolean {
  if (memberControlPaths.some(path => path.test(pathname))) return true;
  const proposal = /^\/village-proposals\/([a-f0-9]{32})\/?$/i.exec(pathname);
  if (proposal) return proposal[1] === proposal[1].toLowerCase();
  return numericMemberControlPaths.some(path => parseIdOrNull(path.exec(pathname)?.[1]) !== null);
}

// Only explicitly selected reading routes use this gate. Writers stay members-only.
async function getReaderImplementation(request: Request, countPublicRead = true): Promise<Reader> {
  if (!publicReading() || await getSessionUser(request)) return requireMember(request);
  const db = await getDb();
  const rate = countPublicRead ? await hitPublicReadLimit(db, request) : null;
  if (rate && !rate.allowed) throw data("Too many reads. Try again later.", { status: 429, headers: { ...rateLimitHeaders(rate), "X-Robots-Tag": "noindex" } });
  return { db };
}

// For members-only screens (users who completed registration). Send logged-out users to login and users still registering to registration. getActiveMember (members.server.ts) decides.
async function requireMemberImplementation(request: Request): Promise<Member> {
  const user = await requireUser(request);
  const db = await getDb();
  const profile = await getSessionProfile(request);
  if (!profile) throw redirect("/onboarding");
  if (request.method === "GET" && trialParticipationRequired() && needsTrialConsent(profile)) {
    const url = documentUrl(request);
    // Keep account controls, personal deletion and appeals reachable before agreement.
    const selfService = /^\/(?:settings(?:\/|$)|appeal\/|notifications(?:\/|$)|following$|suspended$|invites\/(?:new|bulk|shared)$|mcp\/consent$|u\/|t\/[1-9]\d*$|v\/[^/]+\/chat$)/.test(url.pathname)
      || /^\/[tc]\/[1-9]\d*\/history(?:\/(?:current|[1-9]\d*))?$/.test(url.pathname);
    const resource = ["/mentions/suggest", "/navigation-header"].includes(url.pathname);
    if (!selfService && !resource) throw redirect(`/onboarding?${new URLSearchParams({ next: url.pathname + url.search })}`);
  }
  if (request.method === "GET" || request.method === "HEAD") {
    const control = request.method === "GET" && isMemberControlPath(documentUrl(request).pathname);
    const rate = await hitBrowserReadLimit(db, request, user.id, control ? "control" : "shared");
    if (!rate.allowed) throw data("Too many reads. Try again later.", { status: 429, headers: rateLimitHeaders(rate) });
  }
  // Record appointments independently of the authority granted to this session.
  if (!isDraftPreviewRead(request)) await ensureOperatorRow(db, user);
  return { user, profile, db };
}

// Entry point for writes (posts, replies, edits, drafts, reactions, reports, mistranslation reports, token creation, invitations, and moderation actions). Call at the start of an action instead of requireMember.
// Send users still registering to registration and suspended users to the suspension explanation (/suspended). getWriter (members.server.ts) decides.
// (Suspended members may still delete their own entries: requireMember in the action in app/routes/topic.tsx.)
async function requireWriterImplementation(request: Request): Promise<Member> {
  const member = await requireMember(request);
  const writer = await getWriter(member.db, member.user.id, { profile: member.profile });
  if (!writer.ok) {
    switch (writer.reason) {
      case "not_a_member": throw redirect("/onboarding");
      case "suspended": throw redirect("/suspended");
      case "trial_consent_required":
      case "trial_restricted": throw redirect("/onboarding");
    }
  }
  return member;
}

function documentUrl(request: Request): URL {
  const url = new URL(request.url);
  // React Router single-fetch requests can carry a transport suffix and route selector.
  url.pathname = url.pathname.replace(/\/_\.data$/, "/").replace(/\.data$/, "");
  if (url.searchParams.has("_routes")) url.searchParams.delete("_routes");
  return url;
}

// A draft preview issues a stateless confirmation without updating a valid session or an operator row.
function isDraftPreviewRead(request: Request): boolean {
  return (request.method === "GET" || request.method === "HEAD") && /^\/drafts\/\d+\/preview\/?$/.test(documentUrl(request).pathname);
}

type PrivilegedWriteReturn = { returnTo?: string; fallbackPath?: string };

function requestVerification(request: Request, mode: "operator" | "moderation", options: PrivilegedWriteReturn): never {
  const target = documentUrl(request);
  if (request.method === "GET" || request.method === "HEAD") throw redirect(reauthenticationPath(target.pathname + target.search, mode));
  // Some forms submit to another route, such as suspension from the roles page.
  const referrer = URL.parse(request.headers.get("referer") ?? "");
  let back = referrer?.origin === target.origin ? referrer.pathname + referrer.search : options.fallbackPath ?? target.pathname + target.search;
  // Referrers omit fragments. Use the form's local return path when it includes a fragment.
  const fromForm = safeLocalPath(options.returnTo);
  if (fromForm.includes("#")) back = fromForm;
  const returnUrl = new URL(safeLocalPath(back), target.origin);
  returnUrl.searchParams.set(REAUTH_RETURN_PARAM, "1");
  throw redirect(reauthenticationPath(returnUrl.pathname + returnUrl.search + returnUrl.hash, mode), 303);
}

export async function requirePrivilegedWriteSession(request: Request, options: PrivilegedWriteReturn = {}): Promise<void> {
  if (request.method === "GET" || request.method === "HEAD" || await getRequestOperator(request) || await getCredentialSessionFresh(request)) return;
  requestVerification(request, "moderation", options);
}

// Mixed member and moderation routes keep their own denial response for other users.
export async function redirectUnverifiedOperator(request: Request, options: PrivilegedWriteReturn = {}): Promise<void> {
  const user = await getSessionUser(request);
  if (user && isOperatorEmail(user.email) && !await getRequestOperator(request)) requestVerification(request, "operator", options);
}

// Shared invitation revocation remains available to suspended issuers.
export async function requireOperatorAccess(request: Request, options: PrivilegedWriteReturn = {}): Promise<Member> {
  const member = await requireMember(request);
  if (!await getRequestOperator(request)) {
    await redirectUnverifiedOperator(request, options);
    throw data("Not found", { status: 404 });
  }
  return member;
}

export async function requireOperator(request: Request, options?: PrivilegedWriteReturn): Promise<Member> {
  await requireOperatorAccess(request, options);
  return requireWriter(request);
}

// For screens and moderation actions restricted to moderators (with assigned languages) or operators. Return 404 for other members to avoid revealing the screen.
// scope is the assigned area (all languages for operators). As at write entry points, send suspended users to /suspended; they cannot take moderation actions while suspended.
export async function requireModerator(request: Request, options?: PrivilegedWriteReturn): Promise<Member & { scope: ModScope }> {
  const member = await requireMember(request);
  const scope = await getMemberScope(request);
  if (!isModerator(scope)) await requireOperatorAccess(request, options);
  await requireWriter(request);
  await requirePrivilegedWriteSession(request, options);
  return { ...member, scope };
}

// Cache promises before awaiting them: parent and child loaders start concurrently.
// Weak keys bound both successful and rejected resolutions to this HTTP request.
function perRequest<T>(resolve: (request: Request) => Promise<T>, memberId?: (value: T) => string | undefined) {
  const values = new WeakMap<Request, Promise<T>>();
  return async (request: Request): Promise<T> => {
    let value = values.get(request);
    if (!value) { value = resolve(request); values.set(request, value); }
    const result = await value;
    // Loader render scopes are separate even when they share this Request.
    // Cache database work, but attach identity to every consuming scope.
    const member = memberId?.(result);
    if (member !== undefined) setMarkdownMember(member);
    return result;
  };
}
export const getSessionUser = perRequest(getSessionUserImplementation, user => user?.id);
// Locale negotiation and route gates share the same profile read.
export const getSessionProfile = perRequest(async request => {
  const user = await getSessionUser(request);
  return user ? getActiveMember(await getDb(), user.id) : null;
});
// Whether this request's session was created within CREDENTIAL_FRESH_MS.
export async function getCredentialSessionFresh(request: Request): Promise<boolean> {
  return (await getSessionUser(request)) !== null && isCredentialSessionFresh(sessionCreatedAt.get(request));
}
export const requireMember = perRequest(requireMemberImplementation, member => member.user.id);
export const getReader = perRequest(getReaderImplementation, reader => reader.user?.id);
// Translation browser POSTs enforce their own call and pair limits. They retain
// this gate's public/private and membership checks without consuming page reads.
export const getTranslationReader = perRequest(request => getReaderImplementation(request, false), reader => reader.user?.id);
export const requireWriter = perRequest(requireWriterImplementation, member => member.user.id);
// Read-only consumers share one lookup. Mutations recheck under the member lock.
const getSessionEvidence = perRequest(async request => {
  const user = await getSessionUser(request);
  return user ? readSessionEvidence(await getDb(), user.id, sessionIds.get(request)) : null;
});
export const getOperatorEvidence = perRequest(async request => {
  const user = await getSessionUser(request);
  return user && isOperatorEmail(user.email) ? getSessionEvidence(request) : null;
});
// Operator-only checks do not need a moderator-role query.
export const getRequestOperator = perRequest(async request => {
  const user = await getSessionUser(request);
  return !!user && hasOperatorAccess(user.id, await getOperatorEvidence(request));
});
export const getLoginReauthentication = perRequest(async request =>
  checkLoginReauthentication(await getDb(), await getSessionEvidence(request)));
export const getMemberScope = perRequest(async request => {
  const { db, user } = await requireMember(request);
  return getModScope(db, user, await getOperatorEvidence(request));
});
export const getRequestViewer = perRequest(async request => {
  const { user } = await requireMember(request);
  return { userId: user.id, scope: await getMemberScope(request) };
}, viewer => viewer.userId);

export async function loginManagementSession(request: Request): Promise<string | undefined> {
  await getSessionUser(request);
  return sessionIds.get(request);
}
