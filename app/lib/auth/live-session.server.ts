import { and, eq, gt } from "drizzle-orm";
import type { Tx } from "~/lib/db/client.server";
import { session } from "~/lib/db/schema";
import { DAY_MS, RETENTION } from "~/lib/retention";

// Call under the member's lock. Lock the session too so signing out and
// replacing the session are ordered with credential issuance.
export async function lockLiveSession(tx: Tx, userId: string, sessionId: string | undefined, now = new Date()) {
  if (!sessionId) return undefined;
  const [row] = await tx.select({ id: session.id, expiresAt: session.expiresAt }).from(session)
    .where(and(eq(session.id, sessionId), eq(session.userId, userId), gt(session.expiresAt, now),
      gt(session.createdAt, new Date(now.getTime() - RETENTION.sessionAbsoluteDays * DAY_MS))))
    .for("update");
  return row;
}
