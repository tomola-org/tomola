import { eq } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";
import { findLiteral } from "~/lib/combined-search.server";
import { loadFeedItems } from "~/lib/feeds.server";
import { listIntroductions } from "~/lib/introductions.server";
import { loadChanges } from "~/lib/md/changes.server";
import { buildManifest } from "~/lib/md/manifest.server";
import { loadMemberPageContent, resolveMemberPage, setIntroduction, unsetIntroduction } from "~/lib/member-pages.server";
import { personalVillage } from "~/lib/personal-villages.server";
import { publicIndexTopic } from "~/lib/topic-indexing.server";
import { entries, profiles } from "~/lib/db/schema";
import { createTopic, listTopics, type TopicScope } from "~/lib/entries.server";
import { submitTopicForm } from "~/lib/entry-form.server";
import { buildMemberExport } from "~/lib/exports.server";
import { addMember, createTestDb } from "./helpers/db";

afterEach(() => vi.unstubAllEnvs());

it("keeps introductions readable but out of article lists in every order, even after replacement", async () => {
  vi.stubEnv("VILLAGES", "1");
  const db = await createTestDb();
  const userId = "writer";
  await addMember(db, userId, "writer", { homeArea: "en" });
  const village = (await personalVillage(db, userId))!;
  const post = async (body: string, asIntroduction = false) => {
    const result = await createTopic(db, userId, { lang: "en", body }, { asIntroduction });
    if (!result.ok) throw new Error(result.error);
    return result.id;
  };
  const older = await post("Earlier article");
  const intro = await post("I enjoy birdwatching", true);
  const newer = await post("Later article");
  const visible = [newer, older];
  const ids = (rows: { id: number }[]) => rows.map(row => row.id);
  const read = { readLangs: ["en"] as const, displayLang: "en" as const };
  const member = async () => loadMemberPageContent(db, (await resolveMemberPage(db, "writer"))!, { ...read, viewerId: userId, page: 1 });
  for (const order of ["created", "activity", "insightful"] as const) {
    for (const scope of [
      { kind: "all" }, { kind: "author", authorId: userId }, { kind: "village", villageId: village.id },
      { kind: "langs", langs: ["en"] }, { kind: "not-langs", langs: ["ja"] }, { kind: "following-home", userId },
    ] satisfies TopicScope[]) {
      expect(ids((await listTopics(db, scope, { order })).topics)).toEqual(visible);
    }
    expect(ids((await listTopics(db, { kind: "followed", userId }, { order })).topics)).toEqual([newer, intro, older]);
    const second = await listTopics(db, { kind: "all" }, { order, limit: 1, page: 2 });
    expect(ids(second.topics)).toEqual([older]);
    expect(second.hasNext).toBe(false);
  }
  expect((await loadFeedItems(db, { kind: "all" }, null)).map(item => item.title)).toEqual(["Later article", "Earlier article"]);
  expect(ids(await db.select({ id: entries.id }).from(entries).where(publicIndexTopic()).orderBy(entries.id))).toEqual([older, newer]);
  expect(ids((await listIntroductions(db)).topics)).toEqual([intro]);
  expect(ids(await findLiteral(db, "birdwatching", read))).toEqual([intro]);
  expect((await buildManifest(db, { after: 0, k: null })).topics.map(topic => topic.id)).toContain(`p-${intro}`);
  expect(ids((await loadChanges(db, { since: null })).changes)).toContain(intro);
  const initial = await member();
  expect(initial.intro?.id).toBe(intro);
  expect(ids(initial.personal!.topics)).toEqual(visible);

  expect((await setIntroduction(db, userId, older)).ok).toBe(true);
  const replaced = await member();
  expect(replaced.intro?.id).toBe(older);
  expect(ids(replaced.personal!.topics)).toEqual([newer, intro]);
  expect(ids((await listTopics(db)).topics)).toEqual(visible);
  const replacement = await post("My new introduction", true);
  expect((await unsetIntroduction(db, userId, replacement)).ok).toBe(true);
  const cleared = await member();
  expect(cleared.intro).toBeNull();
  expect(ids(cleared.personal!.topics)).toEqual([replacement, newer, intro, older]);
  expect(ids((await listTopics(db)).topics)).toEqual(visible);
});

it("publishes and replaces an introduction within the topic transaction and exports the selection", async () => {
  const db = await createTestDb();
  await addMember(db, "u1", "hana");
  const first = await createTopic(db, "u1", { lang: "ja", body: "My interests." }, { asIntroduction: true });
  if (!first.ok) throw new Error(first.error);
  expect((await db.select().from(profiles).where(eq(profiles.userId, "u1")))[0]).toHaveProperty("introEntryId", first.id);
  const second = await createTopic(db, "u1", { lang: "ja", body: "More interests." }, { asIntroduction: true });
  if (!second.ok) throw new Error(second.error);
  expect((await buildMemberExport(db, "u1")).profile).toHaveProperty("intro_entry_id", second.id);
  expect(await db.select().from(entries)).toHaveLength(2);
  await expect(db.transaction(async tx => {
    await createTopic(tx, "u1", { lang: "ja", body: "Rollback introduction" }, { asIntroduction: true });
    throw new Error("rollback");
  })).rejects.toThrow("rollback");
  expect((await buildMemberExport(db, "u1")).profile).toHaveProperty("intro_entry_id", second.id);
  expect(await db.select().from(entries)).toHaveLength(2);
});

it("rejects a question as an introduction before saving anything", async () => {
  const db = await createTestDb(); await addMember(db, "u1", "hana");
  expect(await createTopic(db, "u1", { lang: "ja", title: "Question", body: "Choose", asksStance: true }, { asIntroduction: true }))
    .toEqual({ ok: false, error: "invalid_intro" });
  expect(await db.select().from(entries)).toHaveLength(0);
});

it("checks the introduction/question conflict after interpreting pasted frontmatter", async () => {
  const db = await createTestDb(); await addMember(db, "u1", "hana");
  const form = new FormData(); form.set("intro", "1");
  form.set("body", "---\ntype: post\ntitle: Question\nasks_stance: true\n---\nChoose");
  expect(await submitTopicForm(db, { user: { id: "u1" }, profile: { homeArea: "ja", readLangs: ["ja"] } }, form))
    .toEqual({ ok: false, error: "invalid_intro" });
  expect(await db.select().from(entries)).toHaveLength(0);
});
