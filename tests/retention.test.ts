import { eq, sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { chatAccessLog, invitationNoteTranslations, invitations, jobs, llmUsage, mediaUploadTickets, notifications, oauthAccessToken, oauthClient, oauthClientAssertion, oauthRefreshToken, pushSubscriptions, rateLimits, reports, retentionHold, session, signingChallenges, verification, villages } from "~/lib/db/schema";
import { createMaintenanceHandlers, ensureCleanupScheduled, runMaintenanceCleanup } from "~/lib/jobs/maintenance-jobs.server";
import { runDueJobs } from "~/lib/jobs/queue.server";
import { runRetentionCleanup } from "~/lib/retention.server";
import { reserveDraftTranslationBudget } from "~/lib/llm/usage.server";
import { RETENTION, RETENTION_BATCH_SIZE, RETENTION_MAX_BATCHES, monthsBefore } from "~/lib/retention";
import { withRetentionBatch } from "~/lib/retention-guard.server";
import { PG_MODE } from "./helpers/pg-test";
import { addMember, createTestDb } from "./helpers/db";
import { auditRetentionTransactions, expectBoundedTransactions } from "./helpers/retention";

const NOW = new Date("2030-03-31T12:00:00Z");
const DAY = 86_400_000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);

it("drains expired OAuth rows after grace while preserving live token references", async () => {
  const db = await createTestDb();
  await addMember(db, "a", "alice");
  await db.insert(oauthClient).values({ id: "fixture", clientId: "fixture", redirectUris: ["https://client.example/callback"] });
  const base = { clientId: "fixture", userId: "a", scopes: ["read"], createdAt: ago(3) };
  const expiries = [{ id: "spent", expiresAt: ago(2) }, { id: "grace", expiresAt: ago(1) }, { id: "current", expiresAt: ago(-1) }];
  await db.insert(oauthClientAssertion).values(expiries);
  await db.insert(oauthRefreshToken).values([
    ...expiries.map(value => ({ ...base, ...value, token: value.id, rotatedAt: ago(2), rotationReplayExpiresAt: ago(2) })),
    { ...base, id: "replay", token: "replay", expiresAt: ago(2), rotatedAt: ago(2), rotationReplayExpiresAt: NOW },
    { ...base, id: "linked", token: "linked", expiresAt: ago(2), rotatedAt: ago(2) },
    ...expiries.map(({ id, expiresAt }) => ({ ...base, id: `unrotated-${id}`, token: `unrotated-${id}`, expiresAt })),
    { ...base, id: "unrotated-linked", token: "unrotated-linked", expiresAt: ago(2) },
  ]);
  await db.insert(oauthAccessToken).values(expiries.map(value => ({
    ...base, ...value, token: value.id, refreshId: value.id === "current" ? "linked" : value.id,
  })));
  await db.insert(oauthAccessToken).values({ ...base, id: "retained", token: "retained", expiresAt: ago(-1), refreshId: "unrotated-linked" });
  const result = await runRetentionCleanup(db, NOW);
  for (const category of ["oauth_access_tokens", "oauth_client_assertions"]) {
    expect(result[category]).toMatchObject({ removed: 1, stop: "complete" });
  }
  expect(result.oauth_refresh_tokens).toMatchObject({ removed: 2, stop: "complete" });
  expect((await db.select({ id: oauthRefreshToken.id }).from(oauthRefreshToken)).map(row => row.id).sort())
    .toEqual(["current", "grace", "linked", "replay", "unrotated-current", "unrotated-grace", "unrotated-linked"]);
  expect((await db.select({ id: oauthAccessToken.id }).from(oauthAccessToken)).map(row => row.id).sort()).toEqual(["current", "grace", "retained"]);
  expect((await db.select({ id: oauthClientAssertion.id }).from(oauthClientAssertion)).map(row => row.id).sort()).toEqual(["current", "grace"]);
});

it("drains upload tickets after 24 hours of expiry and respects retention holds", async () => {
  const db = await createTestDb();
  const userId = "upload-ticket-retention";
  await addMember(db, userId, "upload_ticket_retention");
  const cutoff = ago(1).getTime();
  const old = new Date(cutoff - 1);
  await db.insert(mediaUploadTickets).values([
    { tokenHash: "old-used", expiresAt: old, consumedAt: new Date(cutoff - 2) },
    { tokenHash: "old-unused", expiresAt: old },
    { tokenHash: "boundary", expiresAt: new Date(cutoff) },
    { tokenHash: "newer", expiresAt: new Date(cutoff + 1) },
  ].map(row => ({ ...row, userId, authKind: "oauth" as const, consentId: "consent", clientId: "client",
    accessTokenDigest: "digest", createdAt: new Date(row.expiresAt.getTime() - 300_000) })));
  await db.update(retentionHold).set({ active: true });
  expect((await runRetentionCleanup(db, NOW)).media_upload_tickets).toMatchObject({ removed: 0, stop: "hold" });
  expect(await db.select().from(mediaUploadTickets)).toHaveLength(4);
  await db.update(retentionHold).set({ active: false });
  expect((await runRetentionCleanup(db, NOW)).media_upload_tickets).toMatchObject({ removed: 2, stop: "complete" });
  expect((await db.select().from(mediaUploadTickets)).map(row => row.tokenHash).sort()).toEqual(["boundary", "newer"]);
});

it("uses the supplied clock for notification, session, login, rate-limit and LLM expiry boundaries", async () => {
  const db = await createTestDb();
  await addMember(db, "a", "alice");
  await db.insert(notifications).values([
    { userId: "a", kind: "mention", createdAt: ago(92), readAt: ago(91) },
    { userId: "a", kind: "mention", createdAt: ago(179) },
    { userId: "a", kind: "mention", createdAt: ago(181) },
    { userId: "a", kind: "mention", createdAt: ago(89), readAt: ago(1) },
  ]);
  await db.insert(session).values([
    { id: "expired", token: "expired", userId: "a", createdAt: ago(1), updatedAt: ago(1), expiresAt: NOW },
    { id: "absolute", token: "absolute", userId: "a", createdAt: ago(90), updatedAt: ago(1), expiresAt: ago(-1) },
    { id: "live", token: "live", userId: "a", createdAt: ago(89), updatedAt: ago(1), expiresAt: ago(-1) },
  ]);
  for (const [id, expiresAt] of [["expired", NOW], ["live", ago(-1)]] as const) {
    await db.insert(verification).values({ id, identifier: id, value: "private", expiresAt });
    await db.insert(rateLimits).values({ key: id, windowStart: ago(1), count: 1, expiresAt });
  }
  await db.insert(llmUsage).values([
    { engine: "fake", model: "m", purpose: "translate", createdAt: new Date("2029-02-28T11:59:59Z") },
    { engine: "fake", model: "m", purpose: "translate", createdAt: new Date("2029-02-28T12:00:00Z") },
    { engine: "fake", model: "m", purpose: "translate", createdAt: NOW },
  ]);
  const hold = { model: "fixture", estimateMicro: 50, env: { LLM_MONTHLY_BUDGET_USD: "1" } };
  await reserveDraftTranslationBudget(db, { ...hold, now: ago(1) });
  const oldWorkerHold = await reserveDraftTranslationBudget(db, { ...hold, now: ago(1) });
  await db.update(llmUsage).set({ reserved: false }).where(eq(llmUsage.id, oldWorkerHold));
  const active = await reserveDraftTranslationBudget(db, { ...hold, now: NOW });
  await runRetentionCleanup(db, NOW);
  expect(await db.select().from(notifications)).toHaveLength(2);
  expect((await db.select().from(session)).map(r => r.id)).toEqual(["live"]);
  expect((await db.select().from(verification)).map(r => r.id)).toEqual(["live"]);
  expect((await db.select().from(rateLimits)).map(r => r.key)).toEqual(["live"]);
  const usage = await db.select().from(llmUsage);
  expect(usage.filter(row => row.engine === "fake")).toHaveLength(2);
  expect(usage.filter(row => row.engine !== "fake")).toMatchObject([{ id: active, reserved: true }]);
});

it("retains audit and notification records at the cutoff, holds all categories, and deletes immediately after it", async () => {
  const db = await createTestDb();
  await addMember(db, "a", "alice");
  const [village] = await db.insert(villages).values({ kind: "invite_public", name: "Audit fixture", slug: "audit-fixture" }).returning();
  const [report] = await db.insert(reports).values({ villageId: village.id, reporterId: "a", reason: "other" }).returning();
  await db.insert(chatAccessLog).values({ villageId: village.id, reportId: report.id, readerId: "a", readerHandle: "alice", kind: "context", fromSeq: 0, toSeq: 0, ranges: [], versions: [], reason: "Review", createdAt: monthsBefore(NOW, RETENTION.chatAccessYears * 12) });
  await db.insert(notifications).values([
    { userId: "a", kind: "mention", createdAt: ago(100), readAt: ago(RETENTION.readNotificationDays) },
    { userId: "a", kind: "mention", createdAt: ago(RETENTION.unreadNotificationDays) },
  ]);
  await db.insert(session).values({ id: "s", token: "s", userId: "a", createdAt: ago(1), updatedAt: ago(1), expiresAt: NOW });
  await db.insert(llmUsage).values({ engine: "fake", model: "m", purpose: "translate", createdAt: new Date("2029-02-28T12:00:00Z") });
  await db.insert(signingChallenges).values({ challenge: "c", userId: "a", operation: "create-topic", payload: "private", payloadHash: "p", formHash: "f", createdAt: ago(1), expiresAt: NOW });
  await db.update(retentionHold).set({ active: true });
  await runRetentionCleanup(db, new Date(NOW.getTime() + 1));
  expect(await db.select().from(chatAccessLog)).toHaveLength(1);
  expect(await db.select().from(notifications)).toHaveLength(2);
  expect(await db.select().from(session)).toHaveLength(1);
  expect(await db.select().from(llmUsage)).toHaveLength(1);
  expect(await db.select().from(signingChallenges)).toHaveLength(1);
  await db.update(retentionHold).set({ active: false });
  await runRetentionCleanup(db, NOW);
  expect(await db.select().from(chatAccessLog)).toHaveLength(1);
  expect(await db.select().from(notifications)).toHaveLength(2);
  expect(await db.select().from(llmUsage)).toHaveLength(1);
  await runRetentionCleanup(db, new Date(NOW.getTime() + 1));
  expect(await db.select().from(chatAccessLog)).toEqual([]);
  expect(await db.select().from(notifications)).toEqual([]);
  expect(await db.select().from(session)).toEqual([]);
  expect(await db.select().from(llmUsage)).toEqual([]);
  expect(await db.select().from(signingChallenges)).toEqual([]);
});

it("stops only unstopped push registrations whose authorization expired more than thirty days ago", async () => {
  const db = await createTestDb();
  await addMember(db, "a", "alice");
  const credentials = { p256dh: "fixture-key", auth: "fixture-secret" };
  const [old, boundary, recent, live, stopped] = await db.insert(pushSubscriptions).values([
    { id: "old", authorizedUntil: ago(31) },
    { id: "boundary", authorizedUntil: ago(30) },
    { id: "recent", authorizedUntil: ago(29) },
    { id: "live", authorizedUntil: ago(-1) },
    { id: "stopped", authorizedUntil: ago(31), stoppedReason: "member_stopped", generation: 2 },
  ].map(row => ({
    userId: "a", browserSecretHash: "fixture-hash", vapidPublicKey: "fixture-vapid-key",
    browser: "Firefox", os: "Linux", authorizingSessionId: "fixture-session", createdAt: ago(60),
    ...(row.stoppedReason ? { endpoint: null, p256dh: null, auth: null } : { endpoint: `https://push.example/${row.id}`, ...credentials }),
    ...row,
  }))).returning();

  await db.update(retentionHold).set({ active: true });
  expect((await runRetentionCleanup(db, NOW)).push_subscriptions).toMatchObject({ removed: 0, remaining: 1, stop: "hold" });
  expect(await db.select().from(pushSubscriptions)).toEqual(expect.arrayContaining([old, boundary, recent, live, stopped]));

  await db.update(retentionHold).set({ active: false });
  expect((await runRetentionCleanup(db, NOW)).push_subscriptions).toMatchObject({ removed: 1, remaining: 0, stop: "complete" });
  const rows = await db.select().from(pushSubscriptions);
  expect(rows).toHaveLength(5);
  expect(rows).toEqual(expect.arrayContaining([boundary, recent, live, stopped, {
    ...old, stoppedReason: "expired", generation: old.generation + 1, endpoint: null, p256dh: null, auth: null,
  }]));
});

it("a preservation hold stops the existing maintenance cleanups too, then release resumes them", async () => {
  const db = await createTestDb();
  await addMember(db, "a", "alice");
  await db.insert(jobs).values({ kind: "old", status: "done", updatedAt: ago(31) });
  await db.insert(invitations).values({ id: "i", tokenHash: "x", email: "invitee@example.com", createdBy: "a", expiresAt: ago(31) });
  await db.insert(invitations).values({ id: "used", tokenHash: "used", email: "registered@example.com", createdBy: "a",
    createdAt: ago(40), expiresAt: ago(26), usedAt: ago(31), note: "Private fixture note", noteLang: "en" });
  await db.insert(invitationNoteTranslations).values({ invitationId: "used", lang: "ja", state: "ready", text: "翻訳の見本" });
  await db.insert(verification).values({ id: "v", identifier: "v", value: "private", expiresAt: ago(1) });
  await db.insert(rateLimits).values({ key: "r", windowStart: ago(2), count: 1, expiresAt: ago(1) });
  await db.update(retentionHold).set({ active: true, reason: "test preservation" });
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await ensureCleanupScheduled(db, ago(1));
    await runDueJobs(db, createMaintenanceHandlers(), { now: NOW });
    expect((await db.select().from(jobs).where(eq(jobs.kind, "old")))).toHaveLength(1);
    expect(await db.select().from(invitations)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "i", email: "invitee@example.com" }),
      expect.objectContaining({ id: "used", email: "registered@example.com", note: "Private fixture note" }),
    ]));
    expect(await db.select().from(invitationNoteTranslations)).toHaveLength(1);
    expect(await db.select().from(verification)).toHaveLength(1);
    expect(await db.select().from(rateLimits)).toHaveLength(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("preservation hold"));
    await db.update(retentionHold).set({ active: false, reason: null });
    const results = await runMaintenanceCleanup(db, NOW);
    expect(results.invitation_recipients).toMatchObject({ removed: 2, remaining: 0, stop: "complete" });
    expect((await db.select().from(invitations).where(eq(invitations.id, "used")))[0]).toMatchObject({
      email: null, note: null, noteLang: null, usedAt: ago(31), createdBy: "a",
    });
    expect(await db.select().from(invitationNoteTranslations)).toEqual([]);
    expect(await db.select().from(verification)).toEqual([]);
    expect(await db.select().from(rateLimits)).toEqual([]);
  } finally { log.mockRestore(); }
});

describe("bounded retention on PostgreSQL", () => {
  it("drains 350 expired records in one invocation using transactions of at most 100 rows", async () => {
    const db = await createTestDb();
    await db.insert(verification).values(Array.from({ length: 350 }, (_, i) => ({ id: `v${i}`, identifier: `v${i}`, value: "private", expiresAt: ago(1) })));
    await auditRetentionTransactions(db, [verification]);
    await runRetentionCleanup(db, NOW);
    expect(await db.select().from(verification)).toEqual([]);
    await expectBoundedTransactions(db, 350);
  });

  it("reports the capped backlog and drains it on the next invocation", async () => {
    const db = await createTestDb();
    const size = RETENTION_BATCH_SIZE * RETENTION_MAX_BATCHES;
    await db.insert(verification).values(Array.from({ length: size + 7 }, (_, i) => ({ id: `v${i}`, identifier: `v${i}`, value: "private", expiresAt: ago(1) })));
    const first = await runRetentionCleanup(db, NOW);
    expect(first.verification).toMatchObject({ removed: size, remaining: 7, batches: RETENTION_MAX_BATCHES, stop: "limit" });
    expect(await db.select().from(verification)).toHaveLength(7);
    const next = await runRetentionCleanup(db, NOW);
    expect(next.verification).toMatchObject({ removed: 7, remaining: 0, stop: "complete" });
    expect(await db.select().from(verification)).toEqual([]);
  });

  it("rechecks a newly committed hold between batches", async () => {
    const db = await createTestDb();
    await db.insert(verification).values(Array.from({ length: 350 }, (_, i) => ({ id: `v${i}`, identifier: `v${i}`, value: "private", expiresAt: ago(1) })));
    await db.execute(sql`create function request_hold() returns trigger language plpgsql as $$ begin
      update retention_hold set active = true where id = 1;
      return old;
    end $$`);
    await db.execute(sql`create trigger request_hold after delete on verification for each statement execute function request_hold()`);
    const result = await runRetentionCleanup(db, NOW);
    expect(result.verification).toMatchObject({ removed: 100, remaining: 250, batches: 1, stop: "hold" });
    expect(await db.select().from(verification)).toHaveLength(250);
    await db.execute(sql`drop trigger request_hold on verification`);
    await db.update(retentionHold).set({ active: false });
    await runRetentionCleanup(db, NOW);
    expect(await db.select().from(verification)).toEqual([]);
  });
});

it.skipIf(!PG_MODE)("enabling a hold waits for the in-flight batch and prevents the next batch", { tags: ["postgres"] }, async () => {
  const db = await createTestDb();
  let entered!: () => void, release!: () => void;
  const inside = new Promise<void>(r => { entered = r; });
  const gate = new Promise<void>(r => { release = r; });
  const first = withRetentionBatch(db, async () => { entered(); await gate; return "finished"; });
  await inside;
  const hold = db.update(retentionHold).set({ active: true, reason: "test hold" }).then(() => "held");
  try {
    await expect.poll(async () => {
      const result = await db.execute(sql`select count(*)::int as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and cardinality(pg_blocking_pids(pid)) > 0`) as { rows: { waiting: number }[] };
      return result.rows[0].waiting;
    }).toBeGreaterThan(0);
  } finally { release(); }
  expect(await first).toBe("finished");
  expect(await hold).toBe("held");
  const next = vi.fn(async () => "should not run");
  expect(await withRetentionBatch(db, next)).toBeNull();
  expect(next).not.toHaveBeenCalled();
});

it("fails closed when the permanent hold control row is missing", async () => {
  const db = await createTestDb();
  await db.insert(verification).values({ id: "v", identifier: "v", value: "private", expiresAt: ago(1) });
  await db.delete(retentionHold);
  await expect(runRetentionCleanup(db, NOW)).rejects.toThrow("Missing retention hold control row");
  expect(await db.select().from(verification)).toHaveLength(1);
});

it.each(["rate_limits", "verification"])("shares one elapsed-time budget across maintenance categories, expiring during %s", async category => {
  let elapsed = 0;
  const db = await createTestDb({ logger: { logQuery(query) {
    // Advance a fake monotonic clock during a real mutation, without sleeping.
    if (query.startsWith(`delete from "${category}"`)) elapsed = 60_000;
  } } });
  await db.insert(rateLimits).values(Array.from({ length: 350 }, (_, i) => ({ key: `r${i}`, windowStart: ago(2), count: 1, expiresAt: ago(1) })));
  await db.insert(verification).values(Array.from({ length: 350 }, (_, i) => ({ id: `v${i}`, identifier: `v${i}`, value: "private", expiresAt: ago(1) })));
  await db.insert(jobs).values({ kind: "old", status: "done", updatedAt: ago(31) });
  await auditRetentionTransactions(db, [rateLimits, verification, jobs]);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const result = await runMaintenanceCleanup(db, NOW, { clock: () => elapsed });
    expect(result[category]).toMatchObject({ removed: 100, remaining: 250, batches: 1, stop: "time" });
    expect(result.finished_jobs).toMatchObject({ removed: 0, remaining: 1, batches: 0, stop: "time" });
    if (category === "rate_limits") expect(result.verification).toMatchObject({ removed: 0, remaining: 350, batches: 0, stop: "time" });
    else expect(result.rate_limits).toMatchObject({ removed: 350, remaining: 0, stop: "complete" });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('"stop":"time"'));
    await expectBoundedTransactions(db, category === "rate_limits" ? 100 : 450);
    // A fresh invocation gets its own budget and can finish the backlog.
    const next = await runMaintenanceCleanup(db, NOW, { clock: () => elapsed });
    expect(next.verification).toMatchObject({ remaining: 0, stop: "complete" });
    expect(next.finished_jobs).toMatchObject({ removed: 1, remaining: 0, stop: "complete" });
  } finally { log.mockRestore(); }
});

it("finishes the in-flight transaction and stops maintenance at the worker shutdown signal", async () => {
  const shutdown = new AbortController();
  const db = await createTestDb({ logger: { logQuery(query) {
    if (query.startsWith('delete from "verification"')) shutdown.abort();
  } } });
  await db.insert(verification).values(Array.from({ length: 350 }, (_, i) => ({ id: `v${i}`, identifier: `v${i}`, value: "private", expiresAt: ago(1) })));
  await db.insert(jobs).values({ kind: "old", status: "done", updatedAt: ago(31) });
  await auditRetentionTransactions(db, [verification]);
  await ensureCleanupScheduled(db, ago(1));
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const stats = await runDueJobs(db, createMaintenanceHandlers(), { now: NOW, signal: shutdown.signal });
    expect(stats.done).toBe(1);
    expect(await db.select().from(verification)).toHaveLength(250);
    expect(await db.select().from(jobs).where(eq(jobs.kind, "old"))).toHaveLength(1);
    await expectBoundedTransactions(db, 100);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('"stop":"signal"'));
  } finally { log.mockRestore(); }
});
