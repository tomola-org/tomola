import { randomUUID } from "node:crypto";
import type { Db } from "~/lib/db/client.server";
import { readSessionEvidence } from "~/lib/auth/login-reauthentication.server";
import { eq } from "drizzle-orm";
import { expect } from "vitest";
import { CREDENTIAL_FRESH_MS } from "~/lib/auth/credential-session.server";
import { session } from "~/lib/db/schema";
import { BASE, type Outcome, type RouteHarness } from "./route-harness";

export async function withStaleSession(h: RouteHarness, handle: string, run: () => Promise<void>) {
  const [current] = await h.db.select({ id: session.id, createdAt: session.createdAt, reauthenticatedAt: session.reauthenticatedAt }).from(session).where(eq(session.userId, h.ids[handle]));
  const setTimes = (createdAt: Date, reauthenticatedAt: Date | null) => h.db.update(session).set({ createdAt, reauthenticatedAt }).where(eq(session.id, current.id));
  const stale = new Date(Date.now() - CREDENTIAL_FRESH_MS - 60_000);
  await setTimes(stale, stale);
  try { await run(); }
  finally { await setTimes(current.createdAt, current.reauthenticatedAt); }
}

export function expectModerationReauthentication(result: Outcome, next: string, mode: "moderation" | "operator" = "moderation") {
  expect(result.status).toBe(303);
  const login = new URL(result.location ?? "", BASE);
  expect(login.origin).toBe(BASE);
  expect(login.pathname).toBe("/login");
  expect(login.searchParams.get("reauth")).toBe(mode);
  const destination = new URL(login.searchParams.get("next")!, BASE);
  expect(destination.origin).toBe(BASE);
  expect(destination.searchParams.getAll("reverified")).toEqual(["1"]);
  destination.searchParams.delete("reverified");
  expect(destination.pathname + destination.search + destination.hash).toBe(next);
}

export function expectOperatorPageReauthentication(result: Outcome, next: string) {
  expect(result.status).toBe(302);
  const login = new URL(result.location ?? "", BASE);
  expect(login.origin).toBe(BASE);
  expect(login.pathname).toBe("/login");
  expect(login.searchParams.get("reauth")).toBe("operator");
  expect(login.searchParams.get("next")).toBe(next);
}

export function operatorViewer(userId: string) {
  return { userId, scope: { operator: true, langs: [] } };
}

export async function passkeyEvidence(db: Db, userId: string, now = new Date()) {
  const id = randomUUID();
  await db.insert(session).values({ id, token: id, userId, reauthenticationMethod: "passkey", reauthenticatedAt: now, expiresAt: new Date(now.getTime() + 3600_000) });
  return readSessionEvidence(db, userId, id, now);
}
