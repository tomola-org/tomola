import { createHash } from "node:crypto";
import { and, eq, inArray, isNull, lte, notExists, or } from "drizzle-orm";
import type { createAuth } from "~/lib/auth/auth.server";
import type { Db } from "~/lib/db/client.server";
import { oauthClient, oauthConsent, mcpRevokedToken } from "~/lib/db/schema";
import { getActiveMember } from "~/lib/members.server";
import type { Profile } from "~/lib/profiles.server";
import { authenticateToken, LAST_USED_INTERVAL_MS, type ApiTokenKind } from "~/lib/tokens.server";
import type { McpClientIdentity } from "./drafts.server";
import { verifyLocalMcpJwt } from "./jwt.server";
import { revokedLineId } from "./line.server";
import { MCP_DEFAULT_CHALLENGE_SCOPES } from "~/lib/connect-paths";

type McpOAuthIdentity = { consentId: string; clientId: string; accessTokenDigest: string; lineId: string | null };
type McpCredential = (McpOAuthIdentity & { kind: "oauth"; expiresAt: Date })
  | { kind: "token"; tokenId: number; tokenKind: ApiTokenKind; mediaUpload: boolean; expiresAt: Date | null };
export type McpPrincipal = { userId: string; profile: Profile; scopes: ReadonlySet<string>; client: McpClientIdentity; credential: McpCredential };
export type McpAuth = ReturnType<typeof createAuth>;
export const tokenDigest = (token: string) => createHash("sha256").update(token).digest("hex");
export const bearerToken = (request: Request) => /^Bearer[ \t]+([^\s]+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];

export async function getLiveMcpGrant(db: Db, userId: string, identity: McpOAuthIdentity) {
  // Tokens issued before the line mark was introduced still have a digest.
  const ids = [identity.accessTokenDigest, ...(identity.lineId === null ? [] : [revokedLineId(identity.lineId)])];
  const [grant] = await db.select({ consent: oauthConsent, client: oauthClient }).from(oauthConsent)
    .innerJoin(oauthClient, eq(oauthConsent.clientId, oauthClient.clientId))
    .where(and(eq(oauthConsent.id, identity.consentId), eq(oauthConsent.userId, userId), eq(oauthConsent.clientId, identity.clientId),
      notExists(db.select({ id: mcpRevokedToken.id }).from(mcpRevokedToken).where(inArray(mcpRevokedToken.id, ids)))));
  return grant;
}

export function mcpUnauthorized(baseURL: string, status = 401, scope?: string) {
  const metadata = new URL("/.well-known/oauth-protected-resource/mcp", baseURL).href;
  return Response.json({ error: status === 403 ? "insufficient_scope" : "invalid_token" }, { status, headers: {
    "WWW-Authenticate": `Bearer resource_metadata="${metadata}"${scope ? `, scope="${scope}"` : ""}`,
    "Cache-Control": "private, no-store",
  } });
}

export async function withMcpAuth(request: Request, deps: { db: Db; auth: McpAuth; baseURL: string }, next: (principal: McpPrincipal) => Promise<Response>) {
  const raw = bearerToken(request);
  if (!raw) return mcpUnauthorized(deps.baseURL);
  if (raw.startsWith("tml_")) {
    const result = await authenticateToken(deps.db, raw);
    if (!result.ok) return mcpUnauthorized(deps.baseURL);
    const { id, userId, kind, mediaUpload, name, expiresAt } = result.token;
    const profile = await getActiveMember(deps.db, userId);
    if (!profile) return mcpUnauthorized(deps.baseURL);
    return next({ userId, profile, scopes: new Set([kind, ...(mediaUpload ? ["media"] : [])]), credential: {
      kind: "token", tokenId: id, tokenKind: kind, mediaUpload, expiresAt,
    }, client: {
      key: `token:${id}`, id: `token:${id}`, name, uri: null, tokenId: id,
    } });
  }
  const origin = new URL(deps.baseURL).origin;
  const claims = await verifyLocalMcpJwt(request, deps.auth, origin);
  if (!claims) return mcpUnauthorized(origin, 401, MCP_DEFAULT_CHALLENGE_SCOPES.join(" "));
  // JWT verification alone cannot check live consent, client state or revocation.
  if (typeof claims.sub !== "string" || typeof claims.client_id !== "string" || typeof claims.tomola_consent !== "string" || typeof claims.scope !== "string" || typeof claims.exp !== "number") return mcpUnauthorized(origin);
  const credential = {
    kind: "oauth" as const, consentId: claims.tomola_consent, clientId: claims.client_id,
    accessTokenDigest: tokenDigest(raw), lineId: typeof claims.tomola_line === "string" ? claims.tomola_line : null,
    expiresAt: new Date(claims.exp * 1000),
  };
  const grant = await getLiveMcpGrant(deps.db, claims.sub, credential);
  if (!grant || grant.client.disabled) return mcpUnauthorized(origin);
  const scopes = new Set(claims.scope.split(" ").filter((s) => grant.consent.scopes.includes(s)));
  const profile = await getActiveMember(deps.db, claims.sub);
  if (!profile) return mcpUnauthorized(origin);
  const now = new Date();
  const threshold = new Date(now.getTime() - LAST_USED_INTERVAL_MS);
  if (grant.consent.lastUsedAt === null || grant.consent.lastUsedAt <= threshold) {
    await deps.db.update(oauthConsent).set({ lastUsedAt: now })
      .where(and(eq(oauthConsent.id, grant.consent.id), or(isNull(oauthConsent.lastUsedAt), lte(oauthConsent.lastUsedAt, threshold))));
  }
  return next({ userId: claims.sub, profile, scopes, credential, client: {
    key: `oauth:${claims.client_id}`, id: claims.client_id, name: grant.client.name ?? claims.client_id, uri: grant.client.uri ?? null, tokenId: null,
  } });
}
