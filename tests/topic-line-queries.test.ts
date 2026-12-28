import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { entries, translations } from "~/lib/db/schema";
import { createTopic } from "~/lib/entries.server";
import { renderMarkdown } from "~/lib/markdown.server";
import { readingInfo } from "~/lib/reading.server";
import { loadReadingMinutes } from "~/lib/topic-reading-time.server";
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
  const measure = async (size: number, readingTime = false) => {
    const spy = vi.spyOn(client, "query");
    try {
      const shown = await loadTitleDisplays(db, topics.slice(0, size), { readLangs: ["en"], displayLang: "en", readingTime });
      expect([...shown.values()].every(line => !line.pending)).toBe(true);
      if (readingTime) expect(shown.get(topics[0].id)?.readingMinutes).toBe(1);
      if (readingTime && size === 30) expect(shown.get(topics[29].id)?.readingMinutes).toBe(91);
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
  expect(await measure(1, true)).toHaveLength(one.length + 1);
  await db.update(translations).set({ html: null }).where(eq(translations.entryId, topics[29].id));
  expect(await measure(30, true)).toHaveLength(one.length + 1);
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

it("agrees with the article for cached and uncached originals and translations", async () => {
  const db = await createTestDb();
  await addMember(db, "writer", "writer");
  const rows = [];
  for (const lang of ["ja", "en"] as const) {
    const main = lang === "ja" ? "文".repeat(1200) : "body ".repeat(750);
    const extra = lang === "ja" ? "注".repeat(600) : "aside ".repeat(300);
    const body = [
      "```x<details>\ncode\n```",
      `[start](https://example.org "<details>") ${main}[^note] [end](https://example.org "</details>")`,
      "```x</details>\ncode\n```",
      `::::details[Outer]{open}\n:::details[Inner]\n${extra}\n:::\n::::`,
      `> :::details[Quote]\n> ${extra}\n> :::`,
      `- :::details[List]{open}\n  ${extra}\n  :::`,
      `- Item\n\n  :::details\n  ${extra}\n  :::`,
      `[^note]: ${extra}\n${extra}\n\n    ${extra}`,
      "After the note.",
    ].join("\n\n");
    const html = await renderMarkdown(body);
    const minutes = lang === "ja" ? 3 : 4;
    expect(readingInfo(html, lang).minutes).toBe(minutes);
    const [source, other] = await db.insert(entries).values([
      { kind: "topic", authorId: "writer", lang, body, html },
      { kind: "topic", authorId: "writer", lang: lang === "ja" ? "en" : "ja", body: "Short" },
    ]).returning({ id: entries.id });
    const [translation] = await db.insert(translations).values({
      entryId: other.id, field: "body", lang, kind: "primary", text: body, html,
    }).returning({ id: translations.id });
    rows.push({ id: source.id, minutes }, { id: other.id, translationId: translation.id, minutes });
  }
  const expected = new Map(rows.map(row => [row.id, row.minutes]));
  expect(await loadReadingMinutes(db, rows)).toEqual(expected);
  await db.update(entries).set({ html: null });
  await db.update(translations).set({ html: null });
  expect(await loadReadingMinutes(db, rows)).toEqual(expected);
});

it("includes dominant folds but never footnotes in a list", async () => {
  const db = await createTestDb();
  await addMember(db, "writer", "writer");
  const cases = [
    { outside: 100, inside: 2900, minutes: 6 },
    { outside: 749, inside: 2251, minutes: 6 },
    { outside: 750, inside: 2250, minutes: 2 },
  ];
  const rows = await db.insert(entries).values(cases.map(({ outside, inside }) => ({
    authorId: "writer", kind: "topic", lang: "ja", body: "",
    html: `<p>${"文".repeat(outside)}</p><details>${"内".repeat(inside)}</details><section data-footnotes>${"注".repeat(3000)}</section>`,
  }))).returning({ id: entries.id });
  const minutes = await loadReadingMinutes(db, rows);
  expect(rows.map(row => minutes.get(row.id))).toEqual(cases.map(test => test.minutes));
});

it("respects fences, incomplete directives and footnote paragraphs in cold estimates", async () => {
  const db = await createTestDb();
  await addMember(db, "writer", "writer");
  const main = "word ".repeat(400);
  const extra = "extra ".repeat(800);
  const sources = [
    ...["```", "~~~"].map(fence => [fence + "text", ":::details", extra, ":::", "[^1]:", main, fence].join("\n")),
    [main, "::::details[Unfinished]", extra, ":::"].join("\n"),
    [main, ":::details[Literal]{open .other}", extra, ":::"].join("\n"),
    ["Intro[^1]", "", "[^1]: " + extra, "", "    " + extra, "", main, extra].join("\n"),
    ["Intro[^1]", "", ":::details{open}", main, extra, ":::", "", "[^1]: " + extra].join("\n"),
    [main, ":::details", "```", extra, ":::", ":::details", extra, ":::", extra].join("\n"),
    [main + extra, "", "```inline``` code", "", ":::details", extra, ":::"].join("\n"),
    // The outer fold takes the first closer it can, so a nested one of the same width stays literal.
    [main, ":::details[Outer]", extra, ":::details[Inner]", extra, ":::", extra].join("\n"),
    [main, "::::details[Outer]", ":::details[Inner]", extra, "::::", extra].join("\n"),
  ];
  const rows = await db.insert(entries).values(sources.map(body => ({
    authorId: "writer", kind: "topic", lang: "en", body,
  }))).returning({ id: entries.id });
  const minutes = await loadReadingMinutes(db, rows);
  for (const row of rows) expect(minutes.get(row.id)).toBe(6);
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
  if (oldMentions) await db.update(entries).set({ mentionRevision: 1 }).where(eq(entries.id, result.id));
  const [source] = await db.select().from(entries).where(eq(entries.id, result.id));
  await db.insert(translations).values({ entryId: source.id, field: "body", lang: "en", kind, flags, text: "Translated body", sourceHash: oldSource ? "old" : source.sourceHash, mentionRevision: oldMentions ? source.mentionRevision - 1 : source.mentionRevision });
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
