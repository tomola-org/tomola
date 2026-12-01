import { AsyncLocalStorage } from "node:async_hooks";
import type { ClientDiscovery } from "@better-auth/oauth-provider";
import { APIError } from "better-auth/api";
import { and, eq, gte, isNull, notExists, or } from "drizzle-orm";
import type { Db } from "~/lib/db/client.server";
import { oauthClient, oauthConsent } from "~/lib/db/schema";
import { clientAddress } from "~/lib/http/client-ip.server";
import { hitRateLimit, rateLimitHeaders } from "~/lib/rate-limit.server";
import { DAY_MS } from "~/lib/retention";
import { DCR_JWKS_DISCOVERY_ID } from "./cimd.server";

export const OAUTH_REGISTRATION_LIMITS = {
  perAddress: { limit: 20, windowSeconds: 3600 },
  recentWithoutConsent: 200,
  recentWindowMs: DAY_MS,
  capacityRetryAfterSeconds: 3600,
  bodyBytes: 16 * 1024,
  textCharacters: 200,
  uriCharacters: 2000,
  redirectCount: 10,
} as const;

export class MetadataClientRateLimited extends APIError {
  constructor(readonly oauthError: "rate_limited" | "temporarily_unavailable", rateHeaders: Record<string, string>) {
    super("TOO_MANY_REQUESTS", { error: oauthError }, { ...rateHeaders, "Cache-Control": "no-store" });
  }

  toResponse() {
    return Response.json({ error: this.oauthError }, { status: this.statusCode, headers: this.headers });
  }
}

const metadataClientAdmission = new AsyncLocalStorage<{ denial?: MetadataClientRateLimited }>();

export async function withMetadataClientAdmission<T>(run: () => Promise<T>): Promise<T> {
  const admission: { denial?: MetadataClientRateLimited } = {};
  return metadataClientAdmission.run(admission, async () => {
    const result = await run();
    // Authorize may look up a client when choosing where to render an error.
    // Keep quota denials local even if the provider handles the lookup error.
    if (admission.denial) throw admission.denial;
    return result;
  });
}

export async function admitNewMetadataClient(db: Db, ctx: Parameters<ClientDiscovery["resolve"]>[0]) {
  const admission = metadataClientAdmission.getStore();
  if (admission?.denial) throw admission.denial;
  const source = ctx.request ?? ctx.headers;
  const ip = source ? clientAddress(source) : null;
  if (ip === null) return;
  const rule = OAUTH_REGISTRATION_LIMITS.perAddress;
  // Use the resolver's database binding so prepared-metadata retries roll
  // back their provisional quota charge along with the rest of the attempt.
  const rate = await hitRateLimit(db, { key: `oauth:cimd:ip:${ip}`, ...rule });
  if (rate.allowed) return;
  console.warn(`[http] OAuth new metadata-document client rate limited (limit=${rule.limit})`);
  const denial = new MetadataClientRateLimited(ctx.path === "/oauth2/authorize" ? "rate_limited" : "temporarily_unavailable", rateLimitHeaders(rate));
  if (admission) admission.denial = denial;
  throw denial;
}

export async function registrationCapacityAvailable(db: Db) {
  const cutoff = new Date(Date.now() - OAUTH_REGISTRATION_LIMITS.recentWindowMs);
  const count = await db.$count(oauthClient, and(gte(oauthClient.createdAt, cutoff),
    or(isNull(oauthClient.clientDiscoveryId), eq(oauthClient.clientDiscoveryId, DCR_JWKS_DISCOVERY_ID)),
    notExists(db.select({ id: oauthConsent.id }).from(oauthConsent).where(eq(oauthConsent.clientId, oauthClient.clientId)))));
  return count <= OAUTH_REGISTRATION_LIMITS.recentWithoutConsent;
}

const textFields = ["client_name", "scope", "software_id", "software_version", "software_statement"];
const uriFields = ["client_uri", "logo_uri", "tos_uri", "policy_uri", "jwks_uri", "backchannel_logout_uri"];

export function registrationMetadataLimitError(body: unknown) {
  if (!body || typeof body !== "object") return;
  const fields = body as Record<string, unknown>;
  const tooLong = (value: unknown, max: number) => typeof value === "string" && value.length > max && [...value].length > max;
  const listTooLong = (value: unknown, max: number) => Array.isArray(value) && value.some(item => tooLong(item, max));
  const { textCharacters, uriCharacters, redirectCount } = OAUTH_REGISTRATION_LIMITS;
  if ((Array.isArray(fields.redirect_uris) && fields.redirect_uris.length > redirectCount)
    || listTooLong(fields.redirect_uris, uriCharacters) || listTooLong(fields.post_logout_redirect_uris, uriCharacters)) return "invalid_redirect_uri";
  if (textFields.some(name => tooLong(fields[name], textCharacters)) || listTooLong(fields.contacts, textCharacters)
    || uriFields.some(name => tooLong(fields[name], uriCharacters)) || listTooLong(fields.resources, uriCharacters)) return "invalid_client_metadata";
}
