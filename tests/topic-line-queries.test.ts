import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { entries, translations } from "~/lib/db/schema";
import { createTopic } from "~/lib/entries.server";
import { readingInfo } from "~/lib/reading.server";
import { loadTitleDisplays } from "~/lib/entry-display.server";
import { addMember, createTestDb } from "./helpers/db";

it("batches body eligibility for thirty titled topics without selecting their translated text or HTML", async () => {
  const db = await createTestDb();
  await addMember(db, "writer", "writer");
  const topics: { id: number; lang: "ja"; title: string | null; sourceHash: string | null }[] = [];
  for (let i = 0; i < 30; i++) {
    const result = await createTopic(db, "writer", { lang: "ja", title: `題 ${i}`, body: "長い本文。" });
    if (!result.ok) throw new Error("topic failed");
    const [source] = await db.select().from(entries).where(eq(entries.id, result.id));
    topics.push({ ...source, lang: "ja" as const });
    await db.insert(translations).values({ entryId: source.id, field: "body", lang: "en", kind: "primary", sourceHash: source.sourceHash, text: "Long body ".repeat(10_000), html: "<p>Long body</p>", cardHtml: "<p>Beginning</p>" });
  }
  const client = (db as unknown as { $client: { query: (...args: unknown[]) => unknown } }).$client;
  const measure = async (size: number) => {
    const spy = vi.spyOn(client, "query");
    try {
      const shown = await loadTitleDisplays(db, topics.slice(0, size), { readLangs: ["en"], displayLang: "en" });
      expect([...shown.values()].every(line => !line.pending)).toBe(true);
      // The driver may receive (text, params) or (config, params); older versions put the params in config.values.
      return spy.mock.calls.map(([query, params]) => typeof query === "string"
        ? { sql: query, params: (params as unknown[] | undefined) ?? [] }
        : { sql: (query as { text: string }).text, params: (params as unknown[] | undefined) ?? (query as { values?: unknown[] }).values ?? [] });
    } finally {
      spy.mockRestore();
    }
  };
  const one = await measure(1);
  const thirty = await measure(30);
  expect(one).toHaveLength(2);
  expect(thirty).toHaveLength(one.length);
  for (const queries of [one, thirty]) {
    const body = queries.find(query => query.params.includes("body"))!;
    expect(body).toBeDefined();
    const projection = body.sql.split(/\bfrom\b/i)[0];
    for (const column of ["text", "html", "card_html"]) expect(projection).not.toContain(`"${column}"`);
    expect(projection).toContain('"source_hash"');
    expect(projection).toContain('"mention_revision"');
    expect(projection).toContain('"flags"');
    for (const query of queries) expect(query.sql.split(/\bfrom\b/i)[0]).not.toMatch(/"(?:html|card_html)"/);
  }
});

it.each([
  { kind: "primary", flags: [], oldSource: false, oldMentions: false, pending: false },
  { kind: "primary", flags: ["link_mismatch"], oldSource: false, oldMentions: false, pending: true },
  { kind: "primary", flags: ["untranslated"], oldSource: false, oldMentions: false, pending: true },
  { kind: "primary", flags: [], oldSource: true, oldMentions: false, pending: true },
  { kind: "primary", flags: [], oldSource: false, oldMentions: true, pending: true },
  { kind: "secondary", flags: [], oldSource: false, oldMentions: false, pending: true },
  { kind: "human", flags: ["stale"], oldSource: true, oldMentions: true, pending: false },
])("preserves body display eligibility: %j", async ({ kind, flags, oldSource, oldMentions, pending }) => {
  const db = await createTestDb();
  await addMember(db, "writer", "writer");
  const result = await createTopic(db, "writer", { lang: "ja", title: "題", body: "本文" });
  if (!result.ok) throw new Error("topic failed");
  const [source] = await db.select().from(entries).where(eq(entries.id, result.id));
  await db.insert(translations).values({ entryId: source.id, field: "body", lang: "en", kind, flags, text: "Translated body", sourceHash: oldSource ? "old" : source.sourceHash, mentionRevision: oldMentions ? source.mentionRevision + 1 : source.mentionRevision });
  expect((await loadTitleDisplays(db, [{ ...source, lang: "ja" }], { readLangs: ["en"], displayLang: "en" })).get(source.id)?.pending).toBe(pending);
});

it("still reads translated body text for a titleless headline in a mixed list", async () => {
  const db = await createTestDb();
  await addMember(db, "writer", "writer");
  for (const title of ["題", undefined]) {
    const result = await createTopic(db, "writer", { lang: "ja", title, body: "短い投稿の本文。" });
    if (!result.ok) throw new Error("topic failed");
    const [source] = await db.select().from(entries).where(eq(entries.id, result.id));
    await db.insert(translations).values({ entryId: source.id, field: "body", lang: "en", kind: "primary", text: "The translated remark.", sourceHash: source.sourceHash });
  }
  const topics = (await db.select().from(entries)).map(source => ({ ...source, lang: "ja" as const }));
  const shown = await loadTitleDisplays(db, topics, { readLangs: ["en"], displayLang: "en" });
  expect(shown.get(topics.find(topic => topic.title === null)!.id)).toMatchObject({ text: "The translated remark.", fromBody: true, pending: false });
  expect(shown.get(topics.find(topic => topic.title !== null)!.id)).toMatchObject({ text: "題", fromBody: false, pending: false });
});

it("estimates the body that opens, even if the title and body are in different languages", async () => {
  const db = await createTestDb();
  await addMember(db, "writer", "writer");
  const inputs = [];
  for (const [title, body] of [["First", "文".repeat(998) + " $x^2$"], ["Second", "文".repeat(1000) + " **字**"]]) {
    const result = await createTopic(db, "writer", { lang: "ja", title, body });
    if (!result.ok) throw new Error("topic failed");
    const [source] = await db.select().from(entries).where(eq(entries.id, result.id));
    inputs.push({ ...source, lang: "ja" as const });
  }
  const [first, second] = inputs;
  const translatedHtml = `<p>${"word ".repeat(660)}</p><p><em>fin</em>al</p>`;
  await db.insert(translations).values([
    { entryId: first.id, field: "body", lang: "en", kind: "primary", sourceHash: first.sourceHash, text: "word ".repeat(661), html: translatedHtml },
    { entryId: first.id, field: "body", lang: "en", kind: "human", sourceHash: "old", flags: ["stale"], text: "Old" },
    { entryId: second.id, field: "title", lang: "en", kind: "primary", sourceHash: second.sourceHash, text: "Title only" },
    { entryId: second.id, field: "body", lang: "en", kind: "primary", sourceHash: second.sourceHash, flags: ["untranslated"], text: "Unusable" },
  ]);
  const en = await loadTitleDisplays(db, inputs, { readLangs: ["en"], displayLang: "en", readingTime: true });
  expect(en.get(first.id)?.readingMinutes).toBe(readingInfo(translatedHtml, "en").minutes);
  expect(en.get(second.id)).toMatchObject({ text: "Title only", readingMinutes: 3 });
  const ja = await loadTitleDisplays(db, inputs, { readLangs: ["ja"], displayLang: "en", readingTime: true });
  expect(readingInfo(first.html!, "ja").minutes).toBe(2);
  expect(ja.get(first.id)?.readingMinutes).toBe(2);
  expect(ja.get(second.id)?.readingMinutes).toBe(3);
  await db.update(entries).set({ html: null, body: `[短文](https://example.com/${"x".repeat(1200)})` }).where(eq(entries.id, second.id));
  const cold = await loadTitleDisplays(db, [second], { readLangs: ["ja"], displayLang: "ja", readingTime: true });
  expect(cold.get(second.id)?.readingMinutes).toBe(1);
  expect([...en.values()].some(row => JSON.stringify(row).includes("word word"))).toBe(false);
  expect((await db.select({ seen: translations.everSeen }).from(translations)).every(row => !row.seen)).toBe(true);
});
