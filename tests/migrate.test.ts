import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { migrationsFolder } from "~/lib/db/client.server";
import { explainMigrationError, migrateDatabase, MIGRATE_LOCK_KEY } from "~/lib/db/migrate.server";
import { apiTokens, entries, entryMentionSnapshots, mediaUploadTickets, memberSignatures, oauthClient, oauthConsent, profiles, signingChallenges, user } from "~/lib/db/schema";
import { addMember, createTestDb } from "./helpers/db";
import { migrationsBefore, migrationStatements, addHistoricalMember } from "./helpers/migrations";
import { handleKey } from "~/lib/handles";
import { createScratchDb, REAL_PG_URL, type ScratchDb } from "./helpers/pg-real";

describe("migrateDatabase on PGlite", () => {
  // Running all migrations from the first one can exceed five seconds under CPU load.
  it("applies the migrations and reports nothing to fix on a new database", { timeout: 60_000 }, async () => {
    const result = await migrateDatabase({ kind: "pglite", dataDir: undefined });
    expect(result).toMatchObject({ checked: 0, fixed: [], waited: false });
    expect(result.target).toContain("PGlite");
  });
});

it("clears the stored signing preference while preserving account data and historical evidence", async () => {
  const db = await createTestDb();
  await addMember(db, "signed-before", "signed_before");
  await addMember(db, "ordinary-before", "ordinary_before");
  await db.update(profiles).set({ signPosts: true, passkeyOnly: true, displayName: "Example Name" }).where(eq(profiles.userId, "signed-before"));
  const evidence = {
    userId: "signed-before", operation: "change-handle", payload: "historical payload", payloadHash: "hash",
    challenge: "historical challenge", credentialId: "key", publicKey: "public-key", rpId: "example.org",
    origin: "https://example.org", assertion: { fixture: true }, authenticatorData: "data", clientDataJson: "client-data", signature: "signature",
  };
  await db.insert(memberSignatures).values(evidence);
  await db.insert(signingChallenges).values({
    userId: evidence.userId, operation: evidence.operation, payload: evidence.payload, payloadHash: evidence.payloadHash,
    challenge: evidence.challenge, formHash: "form-hash", createdAt: new Date("2024-12-31"), expiresAt: new Date("2025-01-01"),
  });
  const readProfiles = () => db.select().from(profiles).orderBy(profiles.userId);
  const before = await readProfiles();
  const signatures = await db.select().from(memberSignatures);
  const challenges = await db.select().from(signingChallenges);
  for (const statement of migrationStatements("disable_post_signing")) await db.execute(sql.raw(statement));
  expect(await readProfiles()).toEqual(before.map(row => ({ ...row, signPosts: false })));
  expect(await db.select().from(memberSignatures)).toEqual(signatures);
  expect(await db.select().from(signingChallenges)).toEqual(challenges);
});

describe("explainMigrationError", () => {
  it("points at the CREATE EXTENSION privilege and at a PostgreSQL without pgvector", () => {
    expect(explainMigrationError('permission denied to create extension "vector"')).toContain("superuser");
    expect(explainMigrationError('extension "vector" is not available')).toContain("pgvector/pgvector:pg18");
    expect(explainMigrationError('could not open extension control file "/usr/share/postgresql/18/extension/vector.control"')).toContain("pgvector");
    expect(explainMigrationError("syntax error")).toBeNull();
  });
});

const journalCount = () => (JSON.parse(fs.readFileSync(path.join(migrationsFolder(), "meta", "_journal.json"), "utf8")) as { entries: unknown[] }).entries.length;

// Real PostgreSQL advisory locking and search-key recomputation.
describe.skipIf(!REAL_PG_URL)("pnpm db:migrate on PostgreSQL (TEST_DATABASE_URL)", { tags: ["postgres"] }, () => {
  const scratch: ScratchDb[] = [];
  afterEach(async () => {
    await Promise.all(scratch.splice(0).map((s) => s.drop()));
  });

  it("only repairs missing destinations on request and never infers a historical owner", { timeout: 60_000 }, async () => {
    const s = await createScratchDb();
    scratch.push(s);
    const db = await s.open();
    await addMember(db, "reader", "reader");
    await db.insert(entries).values({ kind: "topic", authorId: "reader", body: "Hello @reader", lang: "en" });
    const config = { kind: "pg" as const, url: s.url };
    await migrateDatabase(config);
    expect(await db.select().from(entryMentionSnapshots)).toEqual([]);
    await migrateDatabase(config, { repairMissingMentions: true });
    expect(await db.select().from(entryMentionSnapshots)).toMatchObject([
      { body: "", bindings: [{ spelling: "@reader", prefix: null, userId: null }] },
    ]);
  });

  async function appliedMigrations(url: string): Promise<number> {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      const res = await client.query<{ n: string }>("SELECT count(*)::text AS n FROM drizzle.__drizzle_migrations");
      return Number(res.rows[0].n);
    } finally {
      await client.end();
    }
  }

  it("applies every migration to a new database, and a second run does nothing", async () => {
    const s = await createScratchDb({ migrate: false });
    scratch.push(s);
    const first = await migrateDatabase({ kind: "pg", url: s.url });
    expect(first).toMatchObject({ target: "PostgreSQL", fixed: [], waited: false });
    expect(await appliedMigrations(s.url)).toBe(journalCount());
    await migrateDatabase({ kind: "pg", url: s.url });
    expect(await appliedMigrations(s.url)).toBe(journalCount());
  });

  it("marks only authors' selected introductions and accepts older writes", { timeout: 60_000 }, async () => {
    const s = await createScratchDb({ migrate: false });
    scratch.push(s);
    const client = await s.admin();
    const old = migrationsBefore("introduction_posts");
    try { await migrate(drizzle({ client }), { migrationsFolder: old }); }
    finally { fs.rmSync(old, { recursive: true, force: true }); }
    const db = await s.open();
    await addHistoricalMember(db, "writer", "writer");
    await addHistoricalMember(db, "reader", "reader");
    const post = (body: string) => client.query("insert into entries (author_id, kind, body, lang) values ('writer', 'topic', $1, 'en') returning id", [body]);
    const draft = () => client.query("insert into drafts (author_id, kind, body, lang) values ('writer', 'topic', 'Unfinished', 'en')");
    const selected = await post("Selected");
    const foreign = await post("Selected by someone else");
    await post("Unselected");
    await draft();
    await client.query("update profiles set intro_entry_id = $1 where user_id = 'writer'", [selected.rows[0].id]);
    await client.query("update profiles set intro_entry_id = $1 where user_id = 'reader'", [foreign.rows[0].id]);

    await migrateDatabase({ kind: "pg", url: s.url });
    await post("Older client");
    await draft();
    expect((await client.query("select body, as_introduction from entries order by id")).rows).toEqual([
      { body: "Selected", as_introduction: true },
      { body: "Selected by someone else", as_introduction: false },
      { body: "Unselected", as_introduction: false },
      { body: "Older client", as_introduction: false },
    ]);
    expect((await client.query("select as_introduction from drafts")).rows).toEqual([{ as_introduction: false }, { as_introduction: false }]);
  });

  it("adds upload tickets to a populated schema without changing existing credentials", { timeout: 60_000 }, async () => {
    const s = await createScratchDb({ migrate: false });
    scratch.push(s);
    const old = migrationsBefore("media_upload_tickets");
    const client = await s.admin();
    try { await migrate(drizzle({ client }), { migrationsFolder: old }); }
    finally { fs.rmSync(old, { recursive: true, force: true }); }
    const db = await s.open();
    const userId = "upload-ticket-upgrade", clientId = "upload-ticket-client";
    await addHistoricalMember(db, userId, "upload_ticket_upgrade");
    const legacy = { userId, name: "Existing draft credential", kind: "draft", mediaUpload: true, tokenHash: "legacy-hash" };
    const [legacyToken] = await db.insert(apiTokens).values(legacy).returning();
    await db.insert(oauthClient).values({ id: clientId, clientId, scopes: ["read", "draft"], redirectUris: ["https://client.example/callback"] });
    const [consent] = await db.insert(oauthConsent).values({ id: "existing-consent", clientId, userId, scopes: ["read", "draft"], createdAt: new Date(), updatedAt: new Date() }).returning();
    expect((await client.query("select to_regclass('media_upload_tickets') as relation")).rows[0].relation).toBeNull();

    await migrateDatabase({ kind: "pg", url: s.url });
    expect(await db.select().from(mediaUploadTickets)).toEqual([]);
    expect(await db.select().from(apiTokens)).toEqual([legacyToken]);
    expect(await db.select().from(oauthConsent)).toEqual([consent]);
    const [newToken] = await db.insert(apiTokens).values({ ...legacy, tokenHash: "new-hash" }).returning();
    const values = { authKind: "token" as const, tokenHash: "ticket-hash", userId, tokenId: newToken.id,
      createdAt: new Date("2030-01-01T12:00:00Z"), expiresAt: new Date("2030-01-01T12:05:00Z") };
    await expect(db.insert(mediaUploadTickets).values({ ...values, consentId: consent.id })).rejects.toThrow();
    await expect(db.insert(mediaUploadTickets).values({ ...values, expiresAt: values.createdAt })).rejects.toThrow();
    await db.insert(mediaUploadTickets).values(values);
    await db.delete(apiTokens).where(eq(apiTokens.id, newToken.id));
    expect(await db.select().from(mediaUploadTickets)).toEqual([]);
  });

  it("waits for another process that holds the lock, and then migrates", async () => {
    const s = await createScratchDb({ migrate: false });
    scratch.push(s);
    const holder = new pg.Client({ connectionString: s.url });
    await holder.connect();
    await holder.query("SELECT pg_advisory_lock($1)", [MIGRATE_LOCK_KEY]);
    const logs: string[] = [];
    let finished = false;
    const running = migrateDatabase({ kind: "pg", url: s.url }, { log: (m) => logs.push(m) }).then((r) => {
      finished = true;
      return r;
    });
    // While the lock is held, create nothing and log that it is waiting.
    await expect.poll(() => logs.length, { timeout: 10_000 }).toBeGreaterThan(0);
    expect(finished).toBe(false);
    const probe = new pg.Client({ connectionString: s.url });
    await probe.connect();
    try {
      await expect.poll(async () => (await probe.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = 'advisory' LIMIT 1")).rowCount, { timeout: 10_000 }).toBe(1);
      expect(finished).toBe(false);
      expect((await probe.query("SELECT to_regclass('public.profiles') AS t")).rows[0].t).toBeNull();
    } finally {
      await probe.end();
    }
    await holder.query("SELECT pg_advisory_unlock($1)", [MIGRATE_LOCK_KEY]);
    await holder.end();
    const result = await running;
    expect(result.waited).toBe(true);
    expect(await appliedMigrations(s.url)).toBe(journalCount());
  });

  it("is safe when two processes start at once: both finish, every migration is applied once", async () => {
    const s = await createScratchDb({ migrate: false });
    scratch.push(s);
    const results = await Promise.all([migrateDatabase({ kind: "pg", url: s.url }), migrateDatabase({ kind: "pg", url: s.url }), migrateDatabase({ kind: "pg", url: s.url })]);
    expect(results).toHaveLength(3);
    expect(await appliedMigrations(s.url)).toBe(journalCount());
  });

  it("recomputes a stale handle_key after migrating, and fails naming the names when two names collide", async () => {
    const s = await createScratchDb();
    scratch.push(s);
    const db = await s.open();
    await db.insert(user).values([
      { id: "u1", name: "", email: "u1@example.com", emailVerified: true },
      { id: "u2", name: "", email: "u2@example.com", emailVerified: true },
    ]);
    // Reproduce legacy Unicode rows only in this disposable database. New signups remain ASCII-only.
    await db.execute(sql`alter table profiles drop constraint profiles_handle_check`);
    // ICU lowercases İ to i plus a combining dot.
    await db.insert(profiles).values({ userId: "u1", handle: "İstanbul", handleKey: "i̇stanbul", homeArea: "ja" });
    const fixed = await migrateDatabase({ kind: "pg", url: s.url });
    expect(fixed.fixed).toEqual(["İstanbul"]);
    expect((await db.select({ key: profiles.handleKey }).from(profiles))[0].key).toBe(handleKey("İstanbul"));
    // Case-sensitive handles permit two rows whose old keys collide under the current computation.
    await db.insert(profiles).values({ userId: "u2", handle: "ISTANBUL", handleKey: "ISTANBUL-old", homeArea: "ja" });
    await expect(migrateDatabase({ kind: "pg", url: s.url })).rejects.toThrow(/handle_key collision.*"İstanbul".*"ISTANBUL"|handle_key collision.*"ISTANBUL".*"İstanbul"/);
    // Release the lock after failure; the next attempt reaches the same error without delay.
    await expect(migrateDatabase({ kind: "pg", url: s.url }, { log: () => {} })).rejects.toThrow(/handle_key collision/);
    await db.execute(sql`update profiles set handle = 'ISTANBUL-2' where user_id = 'u2'`);
    expect((await migrateDatabase({ kind: "pg", url: s.url })).fixed).toEqual(["ISTANBUL-2"]);
  });
});
