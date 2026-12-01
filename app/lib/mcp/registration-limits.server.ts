import { and, eq, gte, isNull, notExists, or } from "drizzle-orm";
import type { Db } from "~/lib/db/client.server";
import { oauthClient, oauthConsent } from "~/lib/db/schema";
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
