import { randomBytes } from "node:crypto";
import { and, count, eq, gt, isNull, sql } from "drizzle-orm";
import type { Db } from "~/lib/db/client.server";
import { apiTokens, mediaUploadTickets } from "~/lib/db/schema";
import { getLiveMcpGrant, tokenDigest, type McpPrincipal } from "~/lib/mcp/auth.server";
import { getActiveMember, getWriter } from "~/lib/members.server";
import { activeApiToken } from "~/lib/tokens.server";

const TICKET_LIFETIME_MS = 5 * 60_000;
const MAX_PENDING_TICKETS = 5;
export const MEDIA_TICKET_PREFIX = "tmu_";

type MediaUploadTicket = typeof mediaUploadTickets.$inferSelect;

export function issueMediaUploadTicket(db: Db, { userId, credential }: McpPrincipal) {
  return db.transaction(async tx => {
    // Only issuance uses this lock. It never takes the site-wide storage lock.
    await tx.execute(sql`select pg_advisory_xact_lock(732106, hashtext(${userId}))`);
    const createdAt = new Date();
    const expiresAt = new Date(Math.min(createdAt.getTime() + TICKET_LIFETIME_MS, credential.expiresAt?.getTime() ?? Infinity));
    if (expiresAt <= createdAt) return { ok: false as const, reason: "expired" as const };
    const [pending] = await tx.select({ count: count() }).from(mediaUploadTickets).where(and(
      eq(mediaUploadTickets.userId, userId), isNull(mediaUploadTickets.consumedAt), gt(mediaUploadTickets.expiresAt, createdAt),
    ));
    if (pending.count >= MAX_PENDING_TICKETS) return { ok: false as const, reason: "pending" as const };
    const raw = MEDIA_TICKET_PREFIX + randomBytes(32).toString("base64url");
    const issuer = credential.kind === "token"
      ? { authKind: credential.kind, tokenId: credential.tokenId }
      : { authKind: credential.kind, consentId: credential.consentId, clientId: credential.clientId,
          accessTokenDigest: credential.accessTokenDigest, lineId: credential.lineId };
    await tx.insert(mediaUploadTickets).values({ ...issuer, tokenHash: tokenDigest(raw), userId, createdAt, expiresAt });
    return { ok: true as const, raw, expiresAt };
  });
}

function unusedTicket(tokenHash: string) {
  return and(eq(mediaUploadTickets.tokenHash, tokenHash), isNull(mediaUploadTickets.consumedAt), gt(mediaUploadTickets.expiresAt, sql`now()`));
}

export async function findMediaUploadTicket(db: Db, raw: string): Promise<MediaUploadTicket | undefined> {
  const [ticket] = await db.select().from(mediaUploadTickets).where(unusedTicket(tokenDigest(raw)));
  return ticket;
}

export async function verifyTicketIssuer(db: Db, ticket: MediaUploadTicket): Promise<"ok" | "unauthorized" | "forbidden"> {
  const profile = await getActiveMember(db, ticket.userId);
  if (!profile) return "unauthorized";
  if (!(await getWriter(db, ticket.userId, { profile })).ok) return "forbidden";
  if (ticket.authKind === "token") {
    if (ticket.tokenId === null) return "unauthorized";
    const [active] = await db.select({ id: apiTokens.id }).from(apiTokens).where(and(eq(apiTokens.id, ticket.tokenId),
      eq(apiTokens.userId, ticket.userId), eq(apiTokens.kind, "draft"), eq(apiTokens.mediaUpload, true), activeApiToken()));
    return active ? "ok" : "unauthorized";
  }
  const { consentId, clientId, accessTokenDigest, lineId } = ticket;
  if (consentId === null || clientId === null || accessTokenDigest === null) return "unauthorized";
  const grant = await getLiveMcpGrant(db, ticket.userId, { consentId, clientId, accessTokenDigest, lineId });
  return grant?.client.disabled === false && grant.consent.scopes.includes("media") ? "ok" : "unauthorized";
}

export async function consumeMediaUploadTicket(db: Db, tokenHash: string): Promise<boolean> {
  const used = await db.update(mediaUploadTickets).set({ consumedAt: sql`now()` }).where(unusedTicket(tokenHash))
    .returning({ tokenHash: mediaUploadTickets.tokenHash });
  return used.length === 1;
}
