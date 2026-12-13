import { eq, lte, sql } from "drizzle-orm";
import type { Db } from "~/lib/db/client.server";
import { mcpRevokedToken, oauthRefreshToken, oauthClient, user, verification } from "~/lib/db/schema";
import { hashMagicLinkToken } from "~/lib/auth/plugins";
import { authMetadataSources, bindAuthToDatabase } from "~/lib/auth/auth.server";
import { mcpUnauthorized, tokenDigest, type McpAuth } from "./auth.server";
import { verifyLocalMcpJwt } from "./jwt.server";
import { deleteRefreshLineAccessTokens, refreshReplayScope, stopRefreshLine } from "./refresh-revocation.server";
import { logOAuthFailure, oauthMachineEndpoint, refreshReplayDescription } from "./oauth-log.server";
import { lineMark } from "./line.server";
import { oauthCodeBinding } from "~/lib/auth/login-method.server";
import { isCredentialSessionFresh } from "~/lib/auth/credential-session.server";
import { stripAccessTokenAuthorizationScheme } from "better-auth/oauth2";
import { MetadataFetchBusy, withPreparedMetadata } from "./cimd.server";
import { AUTHORIZE_PATH, scopeWithOfflineAccess } from "./authorization-scopes.server";
import { metadataResponse } from "@better-auth/oauth-provider";
import { OAUTH_REGISTRATION_PATH } from "~/lib/auth/endpoints.server";
import { MetadataClientRateLimited, OAUTH_REGISTRATION_LIMITS, registrationCapacityAvailable, withMetadataClientAdmission } from "./registration-limits.server";

// Consume bounded machine bodies once. Reconstruct the request so provider parsing has no unchecked stream.
export async function boundedOAuthRequest(request: Request, maxBytes = 64 * 1024): Promise<Request | null> {
  if (!request.body) return request;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    bytes += part.value.byteLength;
    if (bytes > maxBytes) { void reader.cancel(); return null; }
    chunks.push(part.value);
  }
  return new Request(request.url, { method: request.method, headers: request.headers, body: Buffer.concat(chunks), redirect: request.redirect, signal: request.signal });
}

// Unverified values select a stable client mutex only. The OAuth provider verifies every credential afterwards.
export function oauthCandidateClientId(request: Request, form: FormData): string {
  const basic = /^Basic\s+(.+)$/i.exec(request.headers.get("authorization") ?? "");
  if (basic) {
    try { return decodeURIComponent(Buffer.from(basic[1], "base64").toString("utf8").split(":", 1)[0]); }
    catch { return ""; }
  }
  const explicit = form.get("client_id");
  if (typeof explicit === "string" && explicit) return explicit;
  const assertion = form.get("client_assertion");
  // The complete HTTP body has already passed the 64 KiB cap; do not skip a provider-accepted large assertion.
  if (typeof assertion === "string") {
    try {
      const payload = JSON.parse(Buffer.from(assertion.split(".")[1], "base64url").toString("utf8"));
      const candidate = payload.sub ?? payload.iss;
      if (typeof candidate === "string") return candidate;
    } catch { /* Invalid assertions remain the provider's responsibility. */ }
  }
  return "";
}

export async function handleOAuthHttp(request: Request, db: Db, auth: McpAuth, baseURL: string) {
  try {
    return await dispatchOAuthHttp(request, db, auth, baseURL);
  } catch (error) {
    if (!(error instanceof MetadataClientRateLimited)) throw error;
    return error.toResponse();
  }
}

async function dispatchOAuthHttp(request: Request, db: Db, auth: McpAuth, baseURL: string) {
  const path = new URL(request.url).pathname;
  const endpoint = oauthMachineEndpoint(path);
  const registration = request.method === "POST" && path === OAUTH_REGISTRATION_PATH;
  const bounded = await boundedOAuthRequest(request, registration ? OAUTH_REGISTRATION_LIMITS.bodyBytes : undefined);
  if (!bounded) return logOAuthFailure(Response.json({ error: "request_too_large" }, { status: 413 }), endpoint);
  if (registration) return db.transaction(async tx => {
    // Keep the capacity check and registration in order across server processes.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('oauth-client-registration', 0))`);
    if (!(await registrationCapacityAvailable(tx))) {
      console.warn(`[http] OAuth client registration rate limited (limit=${OAUTH_REGISTRATION_LIMITS.recentWithoutConsent})`);
      return Response.json({ error: "rate_limited" }, { status: 429, headers: { ...noStore, "Retry-After": String(OAUTH_REGISTRATION_LIMITS.capacityRetryAfterSeconds) } });
    }
    return bindAuthToDatabase(auth, tx).handler(bounded);
  });
  if (path === "/api/auth/.well-known/oauth-authorization-server") return mcpAuthorizationServerMetadata(auth, bounded);
  if (endpoint) {
    let form: FormData;
    try { form = await bounded.clone().formData(); }
    catch { return logOAuthFailure(Response.json({ error: "invalid_request" }, { status: 400 }), endpoint); }
    // The provider trims grant_type before dispatching.
    const grant = form.get("grant_type");
    const grantType = typeof grant === "string" ? grant.trim() : undefined;
    const invalidRequest = () => logOAuthFailure(Response.json({ error: "invalid_request" }, { status: 400 }), endpoint, grantType);
    // OAuth parameters may not repeat. Better Call otherwise keeps the last value while FormData.get keeps the first.
    const names = new Set<string>();
    for (const [name, value] of form) {
      if (names.has(name) || typeof value !== "string") return invalidRequest();
      names.add(name);
    }
    const basic = /^Basic\s+/i.test(bounded.headers.get("authorization") ?? "");
    if ((basic && (form.has("client_assertion") || form.has("client_secret"))) || (form.has("client_assertion") && form.has("client_secret"))) return invalidRequest();
    const clientId = oauthCandidateClientId(bounded, form);
    const explicit = form.get("client_id");
    if (basic && typeof explicit === "string" && explicit && explicit !== clientId) {
      return logOAuthFailure(Response.json({ error: "invalid_client" }, { status: 400 }), endpoint, grantType);
    }
    let registeredClientId: string | undefined;
    try {
      const result = await withPreparedMetadata(authMetadataSources(auth), bounded.signal, (metadataSources, requirePrepared) => db.transaction(async tx => {
        if (endpoint === "token") {
          const owner = await tokenGrantOwner(tx, form, grantType, clientId);
          if (owner) await tx.select({ id: user.id }).from(user).where(eq(user.id, owner)).for("no key update");
        }
        // The candidate id selects a mutex, never an authenticated identity. The provider still validates it.
        const [client] = await tx.select({ clientId: oauthClient.clientId }).from(oauthClient).where(eq(oauthClient.clientId, clientId)).for("no key update");
        registeredClientId = client?.clientId;
        const transactional = bindAuthToDatabase(auth, tx, metadataSources);
        try {
          const token = endpoint === "token" && grantType === "refresh_token" ? form.get("refresh_token") : null;
          // Hashing the raw token matches storeTokens while the provider has no refresh token prefix or format conversion. A format change can restore family-wide deletion.
          const sent = typeof token === "string" && token ? (await tx.select({
            id: oauthRefreshToken.id, userId: oauthRefreshToken.userId, clientId: oauthRefreshToken.clientId,
            authorizationCodeId: oauthRefreshToken.authorizationCodeId, rotatedAt: oauthRefreshToken.rotatedAt,
          }).from(oauthRefreshToken).where(eq(oauthRefreshToken.token, hashMagicLinkToken(token))))[0] : undefined;
          const replay: ReturnType<typeof refreshReplayScope.getStore> = sent ? { sent } : undefined;
          const processRequest = () => processOAuthHttp(bounded, tx, auth, baseURL, transactional.handler);
          const response = await (replay ? refreshReplayScope.run(replay, processRequest) : processRequest());
          const servedReplay = sent?.rotatedAt && response.status === 200 ? {
            lineMark: sent.authorizationCodeId === null ? null : lineMark(sent.authorizationCodeId),
            secondsSinceRotation: Math.max(0, Math.floor((Date.now() - sent.rotatedAt.getTime()) / 1000)),
          } : null;
          return { response, replay: replay?.outcome, servedReplay };
        } finally {
          // Provider discovery translates transport errors into OAuth responses. Check for a
          // deferred resource explicitly so that even those responses roll back this attempt.
          requirePrepared();
        }
      }));
      let { response } = result;
      if (result.servedReplay) {
        console.log(`[http] OAuth refresh replay served ${JSON.stringify(result.servedReplay)}`);
      }
      if (result.replay) {
        if ("lineMark" in result.replay) {
          console.log(`[http] OAuth refresh replay revoked line ${JSON.stringify(result.replay)}`);
          if (response.status === 400) {
            response = Response.json({ error: "invalid_grant", error_description: refreshReplayDescription }, { status: 400, headers: noStore });
          }
        } else {
          console.log(`[http] OAuth refresh replay deleted all refresh tokens ${JSON.stringify(result.replay)}`);
        }
      }
      return logOAuthFailure(response, endpoint, grantType, registeredClientId);
    } catch (error) {
      if (!(error instanceof MetadataFetchBusy)) throw error;
      return logOAuthFailure(Response.json({ error: "temporarily_unavailable" }, { status: 429, headers: noStore }), endpoint, grantType, registeredClientId);
    }
  }
  return processOAuthHttp(bounded, db, auth, baseURL, auth.handler);
}

// Look up an owner before taking the client lock, in the same order as
// complete revocation. The provider authorizes the request from the live rows.
async function tokenGrantOwner(db: Db, form: FormData, grantType: string | undefined, clientId: string) {
  if (grantType === "refresh_token") {
    const token = form.get("refresh_token");
    if (typeof token !== "string" || !token) return;
    const [row] = await db.select({ userId: oauthRefreshToken.userId, clientId: oauthRefreshToken.clientId })
      .from(oauthRefreshToken).where(eq(oauthRefreshToken.token, hashMagicLinkToken(token)));
    return row?.clientId === clientId ? row.userId : undefined;
  }
  if (grantType !== "authorization_code") return;
  const code = form.get("code");
  if (typeof code !== "string" || !code) return;
  const [row] = await db.select({ value: verification.value }).from(verification)
    .where(eq(verification.identifier, hashMagicLinkToken(code)));
  const binding = row && oauthCodeBinding(row.value);
  return binding?.clientId === clientId ? binding.userId : undefined;
}

export async function mcpAuthorizationServerMetadata(auth: McpAuth, request: Request): Promise<Response> {
  const { backchannel_logout_supported: _logout, backchannel_logout_session_supported: _session, ...metadata } =
    await auth.api.getOAuthServerConfig({ request, asResponse: false });
  delete (metadata as { end_session_endpoint?: string }).end_session_endpoint;
  const response = metadataResponse(metadata);
  return request.method === "HEAD" ? new Response(null, { headers: response.headers }) : response;
}

const noStore = { "Cache-Control": "no-store" };
const wantsHtml = (request: Request) => (request.headers.get("accept") ?? "").includes("text/html");

// A browser that arrives with an authorization request the server refuses is shown a page for people (/mcp/error), with only the error code carried (a short token, never text from the
// request). Anything else, such as an HTTP client, still gets the JSON answer. The refusal stays local either way: nothing is sent to the client's redirect URI.
function humanError(request: Request, error: string): Response | null {
  if (!wantsHtml(request)) return null;
  const code = /^[a-z_]{1,64}$/.test(error) ? error : "other";
  return new Response(null, { status: 303, headers: { Location: `/mcp/error?${new URLSearchParams({ error: code })}`, ...noStore } });
}

// An authorization request from a browser whose login is older than 24 hours (a login must be recent even when a consent already exists) never lets the provider issue a code:
// the member is sent through the consent screen, which asks for the address check first. A client that asked for prompt=none gets the standard error instead.
// The check fails closed: when the session cannot be read, no request goes on to the provider.
async function freshAuthorization(request: Request, auth: McpAuth): Promise<Request | Response> {
  let current: Awaited<ReturnType<typeof auth.api.getSession>>;
  try {
    current = await auth.api.getSession({ headers: request.headers });
  } catch {
    return humanError(request, "server_error") ?? Response.json({ error: "server_error" }, { status: 500, headers: noStore });
  }
  if (!current || isCredentialSessionFresh(current.session.createdAt)) return request;
  const url = new URL(request.url);
  const prompts = (url.searchParams.get("prompt") ?? "").split(" ").filter(Boolean);
  if (prompts.includes("none")) return humanError(request, "login_required") ?? Response.json({ error: "login_required" }, { status: 400, headers: noStore });
  if (prompts.some(prompt => prompt === "consent" || prompt === "login" || prompt === "create")) return request;
  url.searchParams.set("prompt", [...prompts, "consent"].join(" "));
  return new Request(url, { method: request.method, headers: request.headers, redirect: request.redirect });
}

async function processOAuthHttp(bounded: Request, db: Db, auth: McpAuth, baseURL: string, handler: McpAuth["handler"]) {
  let request = bounded;
  if (new URL(request.url).pathname === AUTHORIZE_PATH && request.method === "GET") {
    const checked = await freshAuthorization(request, auth);
    if (checked instanceof Response) return checked;
    request = checked;
    const url = new URL(request.url);
    if (!url.searchParams.has("sig")) {
      const scope = await scopeWithOfflineAccess(db, url.searchParams);
      if (scope !== undefined) {
        url.searchParams.set("scope", scope);
        request = new Request(url, { method: request.method, headers: request.headers, redirect: request.redirect, signal: request.signal });
      }
    }
  }
  const revocation = new URL(request.url).pathname === "/api/auth/oauth2/revoke";
  const form = revocation ? await bounded.clone().formData() : null;
  // Use the same optional authorization scheme normalization as the provider.
  const token = stripAccessTokenAuthorizationScheme(String(form?.get("token") ?? ""));
  // The provider reads a refresh token that was already rotated as a replay and ends every refresh token of the member and client. A revocation
  // sent by the client must end only the token's own line, so a rotated token is handed to the provider as if it were live and put back afterwards.
  // Hashing the raw token matches storeTokens while the provider has no refresh token prefix or format conversion. A format change can restore family-wide deletion.
  const sent = revocation && token ? (await db.select().from(oauthRefreshToken).where(eq(oauthRefreshToken.token, hashMagicLinkToken(token))))[0] : undefined;
  if (sent?.revoked) await db.update(oauthRefreshToken).set({ revoked: null }).where(eq(oauthRefreshToken.id, sent.id));
  const response = await withMetadataClientAdmission(() => handler(request.clone()));
  if (sent) await settleRefreshRevocation(db, sent);
  if (new URL(request.url).pathname === AUTHORIZE_PATH) {
    if (response.status >= 400 && response.status < 500 && wantsHtml(request)) {
      const body = await response.clone().json().catch(() => null) as { error?: unknown } | null;
      const refused = humanError(request, typeof body?.error === "string" ? body.error : "other");
      if (refused) return refused;
    }
    // Better Auth's API result is a JSON redirect instruction, not a browser redirect.
    const result = response.ok ? await response.clone().json().catch(() => null) as { redirect?: boolean; url?: string } | null : null;
    const target = response.headers.get("location") ?? (result?.redirect ? result.url : null);
    if (target) {
      const error = new URL(target, baseURL).searchParams.get("error");
      // DCR/CIMD clients are untrusted. Authorize failures must stay local even
      // when the client registered an exact redirect URI. Explicit consent
      // denial is handled separately after the member's decision.
      if (error !== null) return humanError(request, error) ?? Response.json({ error }, { status: 400, headers: noStore });
    }
    if (result?.redirect && typeof result.url === "string") {
      const headers = new Headers(response.headers);
      headers.delete("content-type"); headers.delete("content-length");
      headers.set("Location", result.url);
      return new Response(null, { status: 302, headers });
    }
  }
  if (!revocation) return response;
  // A revoked refresh token ends that token's line only. The member's consent, and every other line of the same client (another machine, another settings
  // directory of the same tool), stay. Cancelling the whole connection is the settings screen's job (revokeConnection).
  if (response.ok) return response;
  if (response.status !== 400) return response;
  const error = await response.clone().json().catch(() => null) as { error?: string } | null;
  if (error?.error !== "unsupported_token_type") return response;
  // The provider has already authenticated the revoking client. Add JWT revocation after its RFC 7009 validation.
  const clientId = oauthCandidateClientId(request, form!);
  const origin = new URL(baseURL).origin;
  const verify = new Request(`${origin}/mcp`, { headers: { authorization: `Bearer ${token}` } });
  const claims = await verifyLocalMcpJwt(verify, auth, origin);
  if (!claims) return mcpUnauthorized(origin);
  // Revocation of a token from another client succeeds without altering that token (RFC 7009).
  if (claims.client_id !== clientId) return new Response(null, { status: 200 });
  if (typeof claims.exp !== "number") return response;
  await db.delete(mcpRevokedToken).where(lte(mcpRevokedToken.expiresAt, new Date()));
  await db.insert(mcpRevokedToken).values({ id: tokenDigest(token), expiresAt: new Date(claims.exp * 1000) }).onConflictDoNothing();
  return new Response(null, { status: 200 });
}

// Runs after the provider has handled a revocation of a refresh token that exists. The provider revokes the row only when the authenticated client owns it, so a row
// that is revoked now belongs to the caller: end its whole line (rotations share one authorization code), drop the stored replay answers that hold live tokens,
// remove opaque access tokens of the line, and put the line on the revocation list so its access tokens (JWT) stop too. A row that was revoked before is put back as it was.
async function settleRefreshRevocation(db: Db, sent: typeof oauthRefreshToken.$inferSelect) {
  const [after] = await db.select({ revoked: oauthRefreshToken.revoked }).from(oauthRefreshToken).where(eq(oauthRefreshToken.id, sent.id));
  if (after?.revoked && sent.authorizationCodeId) {
    const line = { ...sent, authorizationCodeId: sent.authorizationCodeId };
    await stopRefreshLine(db, line, after.revoked);
    await deleteRefreshLineAccessTokens(db, line);
  }
  if (sent.revoked) await db.update(oauthRefreshToken).set({ revoked: sent.revoked }).where(eq(oauthRefreshToken.id, sent.id));
}
