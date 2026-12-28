import { randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { deleteAccount } from "~/lib/account-delete.server";
import { createAppeal, decideAppeal, listOpenAppeals } from "~/lib/appeals.server";
import { entries, entryRevisions, retentionHold, roles, session } from "~/lib/db/schema";
import { createTopic, editEntry } from "~/lib/entries.server";
import { deleteEntryRevision, readEntryHistory } from "~/lib/entry-history.server";
import { pruneDeletedEntries } from "~/lib/entry-retention.server";
import { fixEntry } from "~/lib/moderation.server";
import { pruneReviewCopies, reviewContents } from "~/lib/revision-protection.server";
import { addMember, createTestDb } from "./helpers/db";
import { bindAuthToDatabase, getAuth, type Auth } from "~/lib/auth/auth.server";
import type { Db } from "~/lib/db/client.server";
import { setupRouteHarness } from "./helpers/route-harness";
import { clockOffsetMs } from "./helpers/clock";
import { PG_MODE } from "./helpers/pg-test";

it("keeps legacy evidence usable until the owner switches all services", async () => {
  const db = await createTestDb();
  await addMember(db, "author", "author");
  await addMember(db, "reviewer", "reviewer");
  await db.insert(roles).values({ userId: "reviewer", role: "moderator", lang: "en" });
  const post = await createTopic(db, "author", { title: "Version", body: "First version", lang: "en" });
  if (!post.ok) throw new Error(post.error);
  await editEntry(db, "author", post.id, { title: "Version", body: "New version" });
  await db.update(entries).set({ hiddenAt: new Date() }).where(eq(entries.id, post.id));
  const [old] = await db.select().from(entryRevisions);
  expect(await deleteEntryRevision(db, "author", post.id, old.id)).toEqual({ ok: true });
  expect((await db.select().from(entryRevisions))[0].reviewCopy?.body).toBe(old.body);
  expect((await readEntryHistory(db, post.id, "author", null, String(old.id), true))?.selected).toBeNull();
  expect((await readEntryHistory(db, post.id, "reviewer", null, String(old.id), true))?.selected?.body).toBe(old.body);
  expect((await db.execute(sql`select count(*)::int as n from evidence.withdrawn`) as { rows: unknown[] }).rows[0]).toEqual({ n: 0 });
});

// This test requires a disposable PostgreSQL cluster with a superuser login.
// All role creation, grants, data and activation roll back together.
it.skipIf(!PG_MODE || process.env.TOMOLA_TEST_EVIDENCE_ROLES !== "1")("isolates withdrawals without changing custody, history or reversal", { tags: ["postgres"], timeout: 30000 }, async () => {
  const h = await setupRouteHarness();
  const db = h.db;
  const rollback = new Error("rollback disposable roles");
  const key = randomBytes(8).toString("hex");
  const [web, worker, review, clean] = ["web", "worker", "review", "clean"].map(r => `review_test_${key}_${r}`);
  try {
    const browserUser = await h.signIn("browser_mod");
    const auth = await getAuth();
    await db.transaction(async tx => {
      for (const role of [web, worker, review, clean]) {
        await tx.execute(sql.raw(`create role ${role} login`));
        await tx.execute(sql.raw(`grant select, insert, update, delete on all tables in schema public to ${role}`));
        await tx.execute(sql.raw(`grant usage on all sequences in schema public to ${role}`));
      }
      await tx.execute(sql.raw(`revoke all on jwks from ${review}`));
      await tx.insert(roles).values({ userId: browserUser, role: "moderator", lang: "en" });
      for (const name of ["author", "editor", "reviewer", "elsewhere", "mentioned"]) await addMember(tx, name, name);
      await tx.insert(roles).values([{ userId: "reviewer", role: "moderator", lang: "en" }, { userId: "elsewhere", role: "moderator", lang: "ja" }]);
      // The isolated store uses the PostgreSQL clock in pg_catalog.
      const now = Date.now() - clockOffsetMs();
      await tx.update(session).set({ createdAt: new Date(now - 60_000), expiresAt: new Date(now + 3600_000) }).where(eq(session.userId, browserUser));
      await tx.insert(session).values(["reviewer", "elsewhere", "expired"].map(id => ({
        id, userId: id === "expired" ? "reviewer" : id, token: id, createdAt: new Date(now - 60_000),
        expiresAt: new Date(now + (id === "expired" ? -1 : 60_000)),
      })));
      const topic = await createTopic(tx, "author", { title: "Version", body: "First @mentioned", lang: "en" });
      if (!topic.ok) throw new Error(topic.error);
      await editEntry(tx, "author", topic.id, { title: "Version", body: "Second" });
      await tx.update(entries).set({ hiddenAt: new Date() }).where(eq(entries.id, topic.id));
      const [first] = await tx.select().from(entryRevisions);
      vi.stubEnv("TOMOLA_REVIEW_EVIDENCE", "isolated");
      await expect(deleteEntryRevision(tx, "author", topic.id, first.id)).rejects.toThrow();
      vi.stubEnv("TOMOLA_REVIEW_EVIDENCE", "");
      expect(await deleteEntryRevision(tx, "author", topic.id, first.id)).toEqual({ ok: true });
      expect((await tx.select().from(entryRevisions))[0].reviewCopy?.body).toBe("First @mentioned");

      const activate = sql`select evidence.activate(${web}, ${worker}, ${review}, ${clean})`;
      await expect(tx.transaction(conn => conn.execute(activate))).rejects.toThrow();
      await tx.execute(sql.raw(`grant usage on schema evidence to ${review}, ${clean}`));
      await tx.execute(sql.raw(`grant execute on function evidence.has_copy(bigint) to ${review}, ${clean}`));
      await tx.execute(sql.raw(`grant execute on function evidence.read_copy(bigint,text,text,bigint,boolean,jsonb) to ${review}`));
      await tx.execute(sql.raw(`grant execute on function evidence.prune_copy(bigint,boolean) to ${clean}`));
      await tx.execute(activate);
      vi.stubEnv("TOMOLA_REVIEW_EVIDENCE", "isolated");
      vi.stubEnv("ENABLED_LANGS", "ja,en");
      const login = async (name: string) => {
        await tx.execute(sql.raw("set local session authorization default"));
        await tx.execute(sql.raw(`set local session authorization ${name}`));
      };
      for (const role of [web, worker, review, clean]) {
        await login(role);
        expect((await tx.select().from(entryRevisions))[0]).toMatchObject({ title: null, body: "", reviewCopy: null });
        await expect(tx.transaction(conn => conn.execute(sql`select * from evidence.withdrawn`))).rejects.toThrow();
        if (role !== review) await expect(tx.transaction(conn => conn.execute(sql`select evidence.read_copy(${first.id},'reviewer','history',null,false,'["en"]')`))).rejects.toThrow();
      }
      await login(web);
      await expect(tx.transaction(conn => conn.update(entryRevisions).set({ reviewCopy: { title: null, body: "Legacy", bindings: [] } }))).rejects.toThrow();
      expect((await readEntryHistory(tx, topic.id, "author", null, String(first.id), true))?.selected).toBeNull();
      await login(review);
      vi.stubEnv("TOMOLA_PROCESS", "reviewer");
      const app = globalThis as { __tomolaDb?: Promise<Db>; __tomolaAuth?: Promise<Auth> };
      app.__tomolaDb = Promise.resolve(tx);
      app.__tomolaAuth = Promise.resolve(bindAuthToDatabase(auth, tx));
      const history = await import("~/routes/entry-history");
      const path = `/t/${topic.id}/history/${first.id}`;
      const args = { id: String(topic.id), version: String(first.id) };
      const read = (request: Request) => h.outcome(() => history.loader(h.args(request, args)));
      expect(await read(h.request(path, { as: "browser_mod" }))).toMatchObject({ status: 200, value: { history: { selected: { body: "First @mentioned" } } } });
      expect((await read(h.request(path, { headers: { cookie: "session=forged", "x-actor": browserUser } }))).status).not.toBe(200);
      for (const sessionId of [undefined, "elsewhere", "expired"]) {
        expect(await readEntryHistory(tx, topic.id, "reviewer", null, String(first.id), true, sessionId)).toBeNull();
      }
      expect((await readEntryHistory(tx, topic.id, "reviewer", null, String(first.id), true, "reviewer"))?.selected?.body).toBe("First @mentioned");
      expect(await readEntryHistory(tx, topic.id, "elsewhere", null, String(first.id), true, "elsewhere")).toBeNull();
      const denied = await tx.execute(sql`select evidence.read_copy(${first.id},'elsewhere','history',null,false,'["en","ja"]') as copy`) as { rows: unknown[] };
      expect(denied.rows[0]).toEqual({ copy: null });

      // Another device's passkey must not elevate an ordinary session.
      vi.stubEnv("OPERATOR_EMAILS", "elsewhere@example.com");
      await tx.insert(roles).values({ userId: "elsewhere", role: "operator", lang: null });
      await tx.insert(session).values({
        id: "fresh", token: "fresh", userId: "elsewhere", createdAt: new Date(now - 60_000),
        reauthenticatedAt: new Date(now - 60_000), reauthenticationMethod: "passkey", expiresAt: new Date(now + 3600_000),
      });
      const asOperator = async (sessionId: string) => (await tx.select({
        copy: reviewContents("elsewhere", true, { purpose: "history" }, sessionId),
      }).from(entryRevisions).where(eq(entryRevisions.id, first.id)))[0].copy;
      expect(await asOperator("elsewhere")).toBeNull();
      expect(await asOperator("fresh")).toMatchObject({ body: "First @mentioned" });
      await login(clean);
      expect((await pruneReviewCopies(tx)).removed).toBe(0);
      await tx.update(entries).set({ hiddenAt: null }).where(eq(entries.id, topic.id));
      await tx.update(retentionHold).set({ active: true });
      expect((await pruneReviewCopies(tx)).removed).toBe(0);
      await tx.update(retentionHold).set({ active: false });
      expect((await pruneReviewCopies(tx)).removed).toBe(1);

      await login(web);
      const reviewer = { id: "reviewer", sessionId: "reviewer", scope: { operator: false, langs: ["en"] as const } };
      for (const restore of [true, false]) {
        const original = { title: "Correction", body: "Withdrawn @mentioned" };
        const question = await createTopic(tx, "author", { ...original, lang: "en", asksStance: true });
        if (!question.ok) throw new Error(question.error);
        const [row] = await tx.update(entries).set({ stanceLockedAt: new Date() }).where(eq(entries.id, question.id)).returning();
        const fixed = await fixEntry(tx, { id: "editor", scope: { operator: true, langs: [] } }, {
          entryId: question.id, title: "Correction", body: "Revised", sourceHash: row.sourceHash, note: "Spelling",
        });
        if (!fixed.ok) throw new Error(fixed.error);
        expect(await deleteEntryRevision(tx, "author", question.id, fixed.revisionId)).toEqual({ ok: true });
        expect((await tx.select().from(entryRevisions).where(eq(entryRevisions.id, fixed.revisionId)))[0].reviewCopy).toBeNull();
        if (restore) {
          const appeal = await createAppeal(tx, "author", fixed.actionId, "Please review");
          if (!appeal.ok) throw new Error(appeal.error);
          expect((await deleteAccount(tx, "mentioned", { confirmation: "mentioned" })).ok).toBe(true);
          await login(review);
          const deniedReviewer = { ...reviewer, sessionId: "elsewhere" };
          expect((await listOpenAppeals(tx, deniedReviewer)).cards).toEqual([]);
          const decision = { decision: "overturned", note: "Reviewed" };
          expect(await decideAppeal(tx, deniedReviewer, appeal.id, decision)).toMatchObject({ ok: false, error: "forbidden" });
          expect(await decideAppeal(tx, reviewer, appeal.id, decision, { chatOnly: true })).toMatchObject({ ok: false, error: "forbidden" });
          expect((await listOpenAppeals(tx, reviewer)).cards[0]?.before).toEqual(original);
          const reviewPage = await import("~/routes/mod-appeals");
          const checkReview = () => h.outcome(() => reviewPage.loader(h.args(h.request("/mod/appeals", { as: "browser_mod" }))));
          expect(await checkReview()).toMatchObject({ status: 200, value: { cards: [{ before: original }] } });
          await tx.delete(session).where(eq(session.userId, browserUser));
          expect((await checkReview()).status).not.toBe(200);
          const details = await tx.execute(sql`select evidence.read_copy(${fixed.revisionId},'reviewer','reverse',${appeal.id},false,'["en"]') as copy`) as { rows: unknown[] };
          expect(details.rows[0]).toMatchObject({ copy: { bindings: [{ userId: null }] } });
          expect(await decideAppeal(tx, reviewer, appeal.id, { decision: "overturned", note: "Reviewed" })).toMatchObject({ ok: true, reversed: true });
          await login(clean);
          expect((await pruneReviewCopies(tx)).removed).toBe(1);
          await login(web);
        } else {
          await tx.update(entries).set({ deletedAt: new Date("2001-01-01") }).where(eq(entries.id, question.id));
          await login(clean);
          expect((await pruneDeletedEntries(tx, new Date())).revisionsPruned).toBe(1);
          expect((await tx.execute(sql`select evidence.has_copy(${fixed.revisionId}) as present`) as { rows: unknown[] }).rows[0]).toEqual({ present: false });
        }
      }
      throw rollback;
    }).catch(error => { if (error !== rollback) throw error; });
  } finally {
    h.restore();
    vi.unstubAllEnvs();
  }
});
