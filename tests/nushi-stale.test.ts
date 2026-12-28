import { deleteEntryRevision } from "~/lib/entry-history.server";
import { reportNushi } from "~/lib/nushi-reports.server";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { migrateWithdrawnNushiCopies } from "~/lib/db/migrate-nushi.server";
import { and, eq, isNull, sql } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";
import { PG_MODE } from "./helpers/pg-test";
import { nushiFixture } from "./helpers/nushi";
import { createReply, createTopic, editEntry } from "~/lib/entries.server";
import { entries, entryRevisions, jobs, nushiAnswers, nushiReports, nushiRequests, nushiSources, nushiTranslations, translations, villages } from "~/lib/db/schema";
import { canRefreshNushi, nushiCounts, processNushiRequest, readNushiAnswer, requestNushiAgain, resolveNushiCompleter, threadNushi } from "~/lib/nushi.server";
import { nushiBody, nushiMarkdownBlocks } from "~/lib/nushi-markdown.server";
import { NushiAnswer } from "~/components/nushi";
import { createNushiTranslationHandlers } from "~/lib/nushi-translations.server";
import { m } from "~/paraglide/messages.js";
import * as literalSearch from "~/lib/combined-search.server";
import * as semanticSearch from "~/lib/search.server";
import * as shortFields from "~/lib/short-field-translation.server";

vi.mock("~/paraglide/messages.js", async () => ({ m: (await import("./helpers/messages-json")).jsonMessages() }));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
async function fixture(options: Parameters<typeof nushiFixture>[0] = {}) {
  const f = await nushiFixture(options);
  await processNushiRequest(f.db, f.request.id);
  const [answer] = await f.db.select().from(nushiAnswers);
  return { ...f, answer };
}
async function edit(f: Awaited<ReturnType<typeof fixture>>, id = f.source, immediate = false) {
  const [entry] = await f.db.select().from(entries).where(eq(entries.id, id));
  expect(await editEntry(f.db, entry.authorId, id, { title: entry.title, body: entry.body + " Updated timing.", lang: entry.lang },
    { now: new Date(entry.createdAt.getTime() + (immediate ? 1000 : 3_600_000)) })).toMatchObject({ ok: true, changed: true });
}
it.each(["source", "immediate", "topic", "caller"])("retains the original answer with a warning after a public %s edit", async kind => {
  const f = await fixture();
  let id = f.source, answerId = f.answer.id;
  if (kind === "topic" || kind === "caller") {
    const call = await createReply(f.db, "nushi-caller", f.topic, { body: "@nushi orchard", lang: "en" });
    if (!call.ok) throw new Error(call.error);
    const [request] = await f.db.select().from(nushiRequests).where(eq(nushiRequests.entryId, call.id));
    await processNushiRequest(f.db, request.id);
    const [answer] = await f.db.select().from(nushiAnswers).where(eq(nushiAnswers.requestId, request.id));
    answerId = answer.id; id = kind === "topic" ? f.topic : call.id;
  }
  const original = await readNushiAnswer(f.db, answerId);
  await edit(f, id, kind === "immediate");
  const view = await readNushiAnswer(f.db, answerId);
  expect(view).toMatchObject({ hidden: false, sourcesChanged: true });
  if (!view || view.hidden || !original || original.hidden) throw new Error("Answer hidden");
  expect(view.answer).toEqual(original.answer);
  expect(nushiBody(view)).toContain(m.nushi_sources_edited());
  const html = renderToStaticMarkup(createElement(NushiAnswer, { answer: view }));
  expect(html).toContain(m.nushi_sources_edited());
  expect((await nushiMarkdownBlocks(f.db, f.topic, [f.topic, id], "en")).join("\n")).toContain("sources_changed: true");
});
it("ignores edits to replies that supplied neither evidence nor context", async () => {
  const f = await fixture();
  const other = await createReply(f.db, "nushi-follower", f.topic, { body: "An unrelated late reply.", lang: "en" });
  if (!other.ok) throw new Error(other.error);
  await edit(f, other.id);
  expect(await readNushiAnswer(f.db, f.answer.id)).toMatchObject({ hidden: false, sourcesChanged: false });
});
it.each(["body", "language", "uncited"])("ignores an unrelated topic's %s edit when only its reply was supplied", async kind => {
  const f = await nushiFixture();
  const root = await createTopic(f.db, "nushi-owner", { body: "An unrelated discussion heading.", lang: "en", village: f.village.slug });
  if (!root.ok) throw new Error(root.error);
  const reply = await createReply(f.db, "nushi-owner", root.id, { body: "Orchard growers need more time.", lang: "en" });
  if (!reply.ok) throw new Error(reply.error);
  vi.spyOn(literalSearch, "findLiteral").mockResolvedValue([{ id: reply.id, threadId: root.id }] as Awaited<ReturnType<typeof literalSearch.findLiteral>>);
  vi.spyOn(semanticSearch, "findSimilar").mockResolvedValue([]);
  const fake = resolveNushiCompleter();
  await processNushiRequest(f.db, f.request.id, kind === "uncited" ? { completer: { ...fake, complete: async () => ({ text: JSON.stringify({ status: "not_confirmed", readings: [] }), inputTokens: 1, outputTokens: 1 }) } } : {});
  const [answer] = await f.db.select().from(nushiAnswers);
  expect(answer.scope.materialIndex.map(item => item.id)).toContain(`e-${reply.id}-body`);
  expect(answer.scope.materialIndex.some(item => item.id.startsWith(`e-${root.id}-`))).toBe(false);
  expect(await f.db.select().from(nushiSources).where(eq(nushiSources.entryId, root.id))).toHaveLength(1);
  if (kind !== "uncited") expect(answer.answer.citations.map(item => item.sourceId)).toContain(`e-${reply.id}-body`);
  const setup = { ...f, answer };
  if (kind === "language") await f.db.update(entries).set({ lang: "de" }).where(eq(entries.id, root.id));
  else await edit(setup, root.id);
  expect((await f.db.select().from(nushiAnswers))[0].sourcesChanged).toBe(false);
  const view = (await readNushiAnswer(f.db, answer.id))!;
  expect(view).toMatchObject({ hidden: false, sourcesChanged: false });
  expect(await canRefreshNushi(f.db, view, "nushi-caller")).toBe(false);
  await edit(setup, reply.id);
  expect((await f.db.select().from(nushiAnswers))[0].sourcesChanged).toBe(true);
  // The read gate independently identifies edits to supplied material.
  await f.db.update(nushiAnswers).set({ sourcesChanged: false }).where(eq(nushiAnswers.id, answer.id));
  expect(await readNushiAnswer(f.db, answer.id)).toMatchObject({ hidden: false, sourcesChanged: true });
  await f.db.update(entries).set({ hiddenAt: new Date() }).where(eq(entries.id, root.id));
  expect(await readNushiAnswer(f.db, answer.id)).toMatchObject({ hidden: true });
});
it("ignores edits to a candidate omitted by the material budget but still closes on its withdrawal", async () => {
  const f = await nushiFixture(), candidates: number[] = [];
  for (let i = 0; i < 4; i++) {
    const topic = await createTopic(f.db, "nushi-owner", { body: `Orchard evidence ${i}. ` + "x".repeat(8_000), lang: "en", village: f.village.slug });
    if (!topic.ok) throw new Error(topic.error);
    candidates.push(topic.id);
  }
  vi.spyOn(literalSearch, "findLiteral").mockResolvedValue(candidates.map(id => ({ id, threadId: id })) as Awaited<ReturnType<typeof literalSearch.findLiteral>>);
  vi.spyOn(semanticSearch, "findSimilar").mockResolvedValue([]);
  await processNushiRequest(f.db, f.request.id);
  const [answer] = await f.db.select().from(nushiAnswers), omitted = candidates.at(-1)!;
  expect(answer.scope.truncated).toBe(true);
  expect(answer.scope.materialIndex.some(item => item.id.startsWith(`e-${omitted}-`))).toBe(false);
  expect(await f.db.select().from(nushiSources).where(eq(nushiSources.entryId, omitted))).toHaveLength(1);
  await edit({ ...f, answer }, omitted);
  expect((await f.db.select().from(nushiAnswers))[0].sourcesChanged).toBe(false);
  const view = (await readNushiAnswer(f.db, answer.id))!;
  expect(view).toMatchObject({ hidden: false, sourcesChanged: false });
  expect(await canRefreshNushi(f.db, view, "nushi-caller")).toBe(false);
  await f.db.update(entries).set({ deletedAt: new Date() }).where(eq(entries.id, omitted));
  expect(await readNushiAnswer(f.db, answer.id)).toMatchObject({ hidden: true });
});
it.each(["deleted", "hidden", "private", "moved", "author", "history", "coalesced"])("withdraws content when its source becomes %s", async kind => {
  const f = await fixture();
  if (kind === "history") {
    await edit(f);
    await f.db.update(entryRevisions).set({ deletedAt: new Date() }).where(eq(entryRevisions.entryId, f.source));
  } else if (kind === "coalesced") {
    // Older edits may have replaced the source without saving a revision.
    await edit(f);
    await f.db.delete(entryRevisions).where(eq(entryRevisions.entryId, f.source));
  } else if (kind === "private") await f.db.update(villages).set({ kind: "closed" }).where(eq(villages.id, f.village.id));
  else if (kind === "moved") {
    const [village] = await f.db.insert(villages).values({ kind: "open", slug: "other-stale-village" }).returning();
    await f.db.update(entries).set({ villageId: village.id }).where(eq(entries.id, f.source));
  } else await f.db.update(entries).set(kind === "deleted" ? { deletedAt: new Date() } : kind === "hidden" ? { hiddenAt: new Date() } : { authorId: "nushi-follower" }).where(eq(entries.id, f.source));
  const view = await readNushiAnswer(f.db, f.answer.id);
  if (kind === "private") expect(view).toBeNull();
  else expect(view).toMatchObject({ hidden: true });
  expect((await f.db.select().from(nushiAnswers))[0].hiddenAt).not.toBeNull();
  expect((await nushiMarkdownBlocks(f.db, f.topic, [f.topic], "en")).join("\n")).not.toContain(f.answer.answer.citations[0].original.quote);
});
it.each(["edit", "delete", "other"])("warns after a supplied translation %s and preserves answer translations", async kind => {
  const f = await nushiFixture();
  const [source] = await f.db.select().from(entries).where(eq(entries.id, f.source));
  await f.db.update(entries).set({ lang: "ja", title: null }).where(eq(entries.id, f.source));
  await f.db.insert(translations).values({ entryId: f.source, lang: "en", text: "A supplied orchard translation.", sourceHash: source.sourceHash, engine: "fake", model: "fake", kind: "primary", field: "body", flags: [] });
  let request = f.request;
  if (kind === "other") {
    const call = await createReply(f.db, "nushi-caller", f.topic, { body: "@nushi orchard", lang: "other", langCode: "eo" });
    if (!call.ok) throw new Error(call.error);
    [request] = await f.db.select().from(nushiRequests).where(eq(nushiRequests.entryId, call.id));
  }
  await processNushiRequest(f.db, request.id);
  const [answer] = await f.db.select().from(nushiAnswers);
  if (kind === "other") expect(answer).toMatchObject({ lang: "other", scope: { materialLanguage: "en" } });
  expect(answer.scope.materialIndex.some(item => item.translation)).toBe(true);
  if (kind !== "other") expect(answer.answer.citations.some(c => c.translation)).toBe(true);
  const [job] = await f.db.select().from(jobs).where(and(eq(jobs.kind, "translate_nushi"), eq(jobs.dedupeKey, `nushi-translation:${answer.id}:ja`)));
  await createNushiTranslationHandlers().translate_nushi(job, { db: f.db, now: new Date() });
  if (kind !== "delete") await f.db.update(translations).set({ text: "Corrected translation." }).where(eq(translations.entryId, f.source));
  else await f.db.delete(translations).where(eq(translations.entryId, f.source));
  const view = await readNushiAnswer(f.db, answer.id, "ja");
  expect(view).toMatchObject({ hidden: false, translated: true, sourcesChanged: true });
  expect((await f.db.select().from(nushiAnswers))[0].sourcesChanged).toBe(true);
  expect(await f.db.select().from(nushiTranslations)).toHaveLength(1);
});
it("limits refresh to the caller and atomically replaces the answer without changing human aggregates", async () => {
  const f = await fixture(); await edit(f);
  const value = (await readNushiAnswer(f.db, f.answer.id))!;
  expect(await canRefreshNushi(f.db, value)).toBe(false);
  expect(await canRefreshNushi(f.db, value, "nushi-follower")).toBe(false);
  expect(await canRefreshNushi(f.db, value, "nushi-caller")).toBe(true);
  expect(await requestNushiAgain(f.db, "nushi-follower", f.answer.id)).toBe(false);
  const reply = await createReply(f.db, "nushi-follower", f.topic, { body: "A human reply to the previous answer.", lang: "en", nushiParentId: f.answer.id });
  expect(reply.ok).toBe(true);
  const [before] = await f.db.select().from(entries).where(eq(entries.id, f.topic));
  expect(await requestNushiAgain(f.db, "nushi-caller", f.answer.id)).toBe(true);
  expect(await requestNushiAgain(f.db, "nushi-caller", f.answer.id)).toBe(true);
  const [request] = await f.db.select().from(nushiRequests).where(eq(nushiRequests.replacesAnswerId, f.answer.id));
  expect((await threadNushi(f.db, f.topic, [f.topic], "en")).requests).toMatchObject([{ state: "pending" }]);
  await processNushiRequest(f.db, request.id);
  const [answer] = await f.db.select().from(nushiAnswers).where(eq(nushiAnswers.requestId, request.id));
  expect(answer).toBeDefined();
  expect(await readNushiAnswer(f.db, f.answer.id)).toMatchObject({ hidden: true, reason: "superseded", supersededById: answer.id });
  expect(await readNushiAnswer(f.db, answer.id)).toMatchObject({ hidden: false, sourcesChanged: false });
  // Equal timestamps must still keep the old marker before the replacement.
  await f.db.update(nushiAnswers).set({ createdAt: f.answer.createdAt });
  expect((await threadNushi(f.db, f.topic, [f.topic], "en")).answers.map(value => value.id)).toEqual([f.answer.id, answer.id]);
  expect(await f.db.select().from(nushiAnswers).where(isNull(nushiAnswers.hiddenAt))).toHaveLength(1);
  expect(await f.db.select().from(nushiRequests)).toHaveLength(2);
  const [after] = await f.db.select().from(entries).where(eq(entries.id, f.topic));
  expect(after.replyCount).toBe(before.replyCount); expect(after.lastActivityAt).toEqual(before.lastActivityAt);
  if (reply.ok) expect((await f.db.select().from(entries).where(eq(entries.id, reply.id)))[0].nushiParentId).toBe(f.answer.id);
  const marker = (await readNushiAnswer(f.db, f.answer.id))!;
  expect(renderToStaticMarkup(createElement(NushiAnswer, { answer: marker }))).toContain(`/nushi/${answer.id}`);
  expect(nushiBody(marker)).toContain(`/nushi/${answer.id}`);
  expect((await nushiMarkdownBlocks(f.db, f.topic, [f.topic], "en")).join("\n")).toContain(`superseded_by: "/nushi/${answer.id}"`);
});
it("keeps calls and answers in their original village when a thread moves", async () => {
  const f = await fixture();
  const followup = await createReply(f.db, "nushi-caller", f.topic, { body: "@nushi more details?", lang: "en", nushiParentId: f.answer.id });
  if (!followup.ok) throw new Error(followup.error);
  const [other] = await f.db.insert(villages).values({ kind: "open", slug: "orchard", name: "Orchard" }).returning();
  await f.db.update(entries).set({ villageId: other.id }).where(eq(entries.id, f.topic));

  expect(await f.db.select().from(nushiRequests).where(eq(nushiRequests.entryId, followup.id))).toMatchObject([{ state: "cancelled" }]);
  expect(await threadNushi(f.db, f.topic, [f.topic, followup.id], "en")).toEqual({ available: true, answers: [], requests: [] });
  expect(await nushiMarkdownBlocks(f.db, f.topic, [f.topic, followup.id], "en")).toEqual([]);
  expect(await readNushiAnswer(f.db, f.answer.id)).toMatchObject({ hidden: true });
  expect(await requestNushiAgain(f.db, "nushi-caller", f.answer.id)).toBe(false);
  expect(await createReply(f.db, "nushi-caller", f.topic, { body: "Wrong context", lang: "en", nushiParentId: f.answer.id }))
    .toMatchObject({ ok: false, error: "parent_not_in_thread" });
  expect(await f.db.select().from(entries).where(eq(entries.id, followup.id))).toMatchObject([{ nushiParentId: f.answer.id, deletedAt: null }]);

  // Even an answer without source snapshots must be scoped to the village of its call.
  await f.db.delete(nushiSources).where(eq(nushiSources.answerId, f.answer.id));
  await f.db.update(nushiAnswers).set({ hiddenAt: null, hiddenReason: null }).where(eq(nushiAnswers.id, f.answer.id));
  expect(await readNushiAnswer(f.db, f.answer.id)).toMatchObject({ hidden: true });
  expect(await nushiCounts(f.db, [f.topic])).toEqual(new Map());
  const call = await createReply(f.db, "nushi-caller", f.topic, { body: "@nushi ask in the new village", lang: "en" });
  if (!call.ok) throw new Error(call.error);
  const [request] = await f.db.select().from(nushiRequests).where(eq(nushiRequests.entryId, call.id));
  await processNushiRequest(f.db, request.id);
  const view = await threadNushi(f.db, f.topic, [f.topic, followup.id, call.id], "en");
  expect(view.answers).toMatchObject([{ hidden: false, villageId: other.id }]);
  expect(await nushiCounts(f.db, [f.topic])).toEqual(new Map([[f.topic, 1]]));
});
it("allows a source-withdrawn answer to be refreshed while its public call survives", async () => {
  const f = await fixture();
  await f.db.update(entries).set({ deletedAt: new Date() }).where(eq(entries.id, f.source));
  expect(await canRefreshNushi(f.db, (await readNushiAnswer(f.db, f.answer.id))!, "nushi-caller")).toBe(true);
  expect(await requestNushiAgain(f.db, "nushi-caller", f.answer.id)).toBe(true);
  const [request] = await f.db.select().from(nushiRequests).where(eq(nushiRequests.replacesAnswerId, f.answer.id));
  await processNushiRequest(f.db, request.id);
  expect(await f.db.select().from(nushiAnswers).where(isNull(nushiAnswers.hiddenAt))).toHaveLength(1);
});
it.each(["deleted", "hidden", "disabled"])("refuses refresh after the calling topic is %s", async kind => {
  const f = await fixture(); await edit(f);
  await f.db.update(entries).set(kind === "deleted" ? { deletedAt: new Date() } : kind === "hidden" ? { hiddenAt: new Date() } : { nushiDisabled: true }).where(eq(entries.id, f.topic));
  expect(await readNushiAnswer(f.db, f.answer.id)).toBeNull();
  expect(await requestNushiAgain(f.db, "nushi-caller", f.answer.id)).toBe(false);
});
it.each(["limit", "budget"])("retains the stale answer when refreshing reaches the %s", async failure => {
  const f = await fixture(); await edit(f);
  expect(await requestNushiAgain(f.db, "nushi-caller", f.answer.id)).toBe(true);
  const [request] = await f.db.select().from(nushiRequests).where(eq(nushiRequests.replacesAnswerId, f.answer.id));
  const fake = resolveNushiCompleter(), complete = vi.fn(fake.complete);
  const env = { ...process.env, ...(failure === "limit" ? { VILLAGE_NUSHI_MEMBER_DAILY_LIMIT: "1" } : { VILLAGE_NUSHI_LLM_MONTHLY_BUDGET_USD: "0" }) };
  await processNushiRequest(f.db, request.id, { env, completer: { ...fake, complete } });
  expect((await f.db.select().from(nushiRequests).where(eq(nushiRequests.id, request.id)))[0]).toMatchObject({ state: "failed", failure });
  expect(complete).not.toHaveBeenCalled();
  expect(await f.db.select().from(nushiAnswers)).toHaveLength(1);
  expect(await readNushiAnswer(f.db, f.answer.id)).toMatchObject({ hidden: false, sourcesChanged: true });
});
it("keeps warnings local and propagates withdrawal through AI follow-ups", async () => {
  const f = await fixture();
  vi.stubEnv("VILLAGE_NUSHI_AUTHOR_DAILY_LIMIT", "1");
  const call = await createReply(f.db, "nushi-caller", f.topic, { body: "@nushi another detail", lang: "en", nushiParentId: f.answer.id });
  if (!call.ok) throw new Error(call.error);
  const [request] = await f.db.select().from(nushiRequests).where(eq(nushiRequests.entryId, call.id));
  await processNushiRequest(f.db, request.id);
  const [child] = await f.db.select().from(nushiAnswers).where(eq(nushiAnswers.requestId, request.id));
  expect(child).toBeDefined();
  await edit(f);
  expect(await readNushiAnswer(f.db, f.answer.id)).toMatchObject({ hidden: false, sourcesChanged: true });
  expect(await readNushiAnswer(f.db, child.id)).toMatchObject({ hidden: false, sourcesChanged: false });
  await f.db.update(nushiAnswers).set({ hiddenAt: new Date(), hiddenReason: "moderation" }).where(eq(nushiAnswers.id, f.answer.id));
  expect(await readNushiAnswer(f.db, child.id)).toMatchObject({ hidden: true });
});
it("uses the generic hidden marker for follow-ups withdrawn by replacement", async () => {
  const f = await fixture();
  vi.stubEnv("VILLAGE_NUSHI_AUTHOR_DAILY_LIMIT", "1");
  const call = await createReply(f.db, "nushi-caller", f.topic, { body: "@nushi another detail", lang: "en", nushiParentId: f.answer.id });
  if (!call.ok) throw new Error(call.error);
  const [childRequest] = await f.db.select().from(nushiRequests).where(eq(nushiRequests.entryId, call.id));
  await processNushiRequest(f.db, childRequest.id);
  const [child] = await f.db.select().from(nushiAnswers).where(eq(nushiAnswers.requestId, childRequest.id));
  await edit(f);
  await requestNushiAgain(f.db, "nushi-caller", f.answer.id);
  const [request] = await f.db.select().from(nushiRequests).where(eq(nushiRequests.replacesAnswerId, f.answer.id));
  await processNushiRequest(f.db, request.id);
  const view = (await readNushiAnswer(f.db, child.id))!;
  expect(view).toMatchObject({ hidden: true, reason: "context_hidden" });
  const html = renderToStaticMarkup(createElement(NushiAnswer, { answer: view }));
  expect(html).toContain(m.nushi_hidden());
  expect(html).not.toContain(m.nushi_source_unavailable());
  expect(html).not.toContain(child.answer.readings[0]?.text ?? "UNEXPECTED_ANSWER_TEXT");
});

it("loads history only for mismatched source versions", async () => {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const f = await fixture({ logger: { logQuery(sql, params) { queries.push({ sql, params }); } } });
  queries.length = 0;
  expect(await readNushiAnswer(f.db, f.answer.id)).toMatchObject({ hidden: false, sourcesChanged: false });
  expect(queries.filter(query => query.sql.includes('from "entry_revisions"'))).toHaveLength(0);
  await edit(f);
  queries.length = 0;
  expect(await readNushiAnswer(f.db, f.answer.id)).toMatchObject({ hidden: false, sourcesChanged: true });
  const history = queries.filter(query => query.sql.includes('from "entry_revisions"'));
  expect(history).toHaveLength(1);
  const [source] = await f.db.select().from(nushiSources).where(and(eq(nushiSources.answerId, f.answer.id), eq(nushiSources.entryId, f.source)));
  expect(history[0].params).toEqual([f.source, source.revision]);
  expect(history[0].params).not.toContain(f.topic);
});

it("reads a page of answers in batches and applies visibility to each answer", async () => {
  let queries = 0;
  const f = await fixture({ logger: { logQuery() { queries++; } } });
  const entryIds = [f.topic];
  for (let i = 1; i <= 3; i++) {
    const reply = await createReply(f.db, "nushi-caller", f.topic, { body: `@nushi orchard question ${i}`, lang: "en" });
    if (!reply.ok) throw new Error(reply.error);
    entryIds.push(reply.id);
    const [request] = await f.db.select().from(nushiRequests).where(eq(nushiRequests.entryId, reply.id));
    await processNushiRequest(f.db, request.id);
  }
  await f.db.insert(nushiTranslations).values({ answerId: f.answer.id, lang: "ja", readings: ["果樹園の計画について。"], engine: "fake", model: "fake" });
  queries = 0;
  const first = await threadNushi(f.db, f.topic, [f.topic], "ja");
  const oneAnswerQueries = queries;
  expect(first.answers).toMatchObject([{ id: f.answer.id, translated: true }]);
  queries = 0;
  const page = await threadNushi(f.db, f.topic, entryIds, "ja");
  expect(queries).toBe(oneAnswerQueries);
  expect(page.answers.map(answer => answer.entryId)).toEqual(entryIds);
  expect(page.answers).toEqual(await Promise.all(page.answers.map(answer => readNushiAnswer(f.db, answer.id, "ja"))));

  await f.db.update(entries).set({ hiddenAt: new Date() }).where(eq(entries.id, entryIds[3]));
  const updated = await threadNushi(f.db, f.topic, entryIds, "ja");
  expect(updated.answers.map(answer => answer.hidden)).toEqual([false, false, false, true]);
  expect(updated.answers[0]).toEqual(first.answers[0]);
  expect(updated.answers[3]).not.toHaveProperty("answer");
});

const pg = it.skipIf(!PG_MODE);
pg("serializes double refresh submissions across PostgreSQL connections", async () => {
  const f = await fixture(); await edit(f);
  expect(await Promise.all([requestNushiAgain(f.db, "nushi-caller", f.answer.id), requestNushiAgain(f.db, "nushi-caller", f.answer.id)])).toEqual([true, true]);
  const requests = await f.db.select().from(nushiRequests).where(eq(nushiRequests.replacesAnswerId, f.answer.id));
  expect(requests).toHaveLength(1);
  await processNushiRequest(f.db, requests[0].id);
  expect(await f.db.select().from(nushiAnswers).where(isNull(nushiAnswers.hiddenAt))).toHaveLength(1);
  expect(await requestNushiAgain(f.db, "nushi-caller", f.answer.id)).toBe(false);
});
pg.each(["edit", "delete", "call-delete"])("does not replace the answer across a concurrent %s", async kind => {
  const f = await fixture(); await edit(f);
  await requestNushiAgain(f.db, "nushi-caller", f.answer.id);
  const [request] = await f.db.select().from(nushiRequests).where(eq(nushiRequests.replacesAnswerId, f.answer.id));
  let entered!: () => void, release!: () => void;
  const entering = new Promise<void>(resolve => { entered = resolve; });
  const releasing = new Promise<void>(resolve => { release = resolve; });
  const fake = resolveNushiCompleter();
  const processing = processNushiRequest(f.db, request.id, { completer: { ...fake, async complete(req) { entered(); await releasing; return fake.complete(req); } } });
  await entering;
  try {
    if (kind === "edit") await edit(f);
    else await f.db.update(entries).set({ deletedAt: new Date() }).where(eq(entries.id, kind === "call-delete" ? f.topic : f.source));
  } finally { release(); }
  await processing;
  expect(await f.db.select().from(nushiAnswers)).toHaveLength(1);
  expect((await f.db.select().from(nushiAnswers))[0].supersededById).toBeNull();
  expect(await f.db.select().from(nushiAnswers).where(isNull(nushiAnswers.hiddenAt))).toHaveLength(kind === "edit" ? 1 : 0);
});

it("marks stale answers in MCP and excludes their content after history deletion", async () => {
  const { handlePublicMcpRequest } = await import("~/lib/mcp/server.server");
  const f = await fixture(); await edit(f);
  const baseURL = "https://forum.example.org";
  const read = async () => {
    const response = await handlePublicMcpRequest(new Request(`${baseURL}/mcp/public`, {
      method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "tomola_thread", arguments: { id: f.topic, lang: "en" } } }),
    }), { db: f.db, baseURL });
    expect(response.status).toBe(200);
    const text = await response.text();
    return JSON.parse(response.headers.get("content-type")?.includes("text/event-stream") ? /^data: (.+)$/m.exec(text)![1] : text);
  };
  const stale = JSON.stringify(await read());
  expect(stale).toContain("sources_changed: true");
  expect(stale).toContain(m.nushi_sources_edited());
  const quote = f.answer.answer.citations[0].original.quote;
  expect(stale).toContain(quote);
  const [old] = await f.db.select().from(entryRevisions).where(eq(entryRevisions.entryId, f.source));
  await f.db.update(entries).set({ hiddenAt: new Date() }).where(eq(entries.id, f.source));
  expect(await deleteEntryRevision(f.db, "nushi-owner", f.source, old.id)).toEqual({ ok: true });
  await f.db.update(entries).set({ hiddenAt: null }).where(eq(entries.id, f.source));
  expect((await f.db.select().from(entryRevisions).where(eq(entryRevisions.id, old.id)))[0].reviewCopy?.body).toBe(old.body);
  const [erased] = await f.db.select().from(nushiAnswers).where(eq(nushiAnswers.id, f.answer.id));
  expect(JSON.stringify(erased.answer)).not.toContain(quote);
  expect(await f.db.select().from(nushiSources).where(eq(nushiSources.entryId, f.source))).toMatchObject([{ sourceHash: "", textHash: null }]);
  const hidden = JSON.stringify(await read());
  expect(hidden).not.toContain(quote);
  expect(hidden).toContain("hidden: true");
});

it("resumes interrupted cleanup of copies retained by older withdrawals", async () => {
  const f = await fixture();
  const quote = f.answer.answer.citations[0].original.quote;
  await edit(f);
  const [old] = await f.db.select().from(entryRevisions).where(eq(entryRevisions.entryId, f.source));
  await f.db.update(entryRevisions).set({ title: null, body: "", deletedAt: new Date() }).where(eq(entryRevisions.id, old.id));
  await f.db.execute(sql`insert into revision_control.nushi_repairs
    select * from revision_control.erased_mentions where entry_id = ${f.source} and last_revision = ${old.mentionRevision}`);
  const answer = async () => (await f.db.select().from(nushiAnswers).where(eq(nushiAnswers.id, f.answer.id)))[0];
  await expect(f.db.transaction(async tx => {
    expect(await migrateWithdrawnNushiCopies(tx)).toBe(1);
    throw new Error("Interrupted migration");
  })).rejects.toThrow("Interrupted migration");
  expect(JSON.stringify((await answer()).answer)).toContain(quote);
  expect(await migrateWithdrawnNushiCopies(f.db)).toBe(1);
  expect(JSON.stringify((await answer()).answer)).not.toContain(quote);
  expect((await answer()).hiddenAt).not.toBeNull();
  expect(await migrateWithdrawnNushiCopies(f.db)).toBe(0);
});

it("keeps identical current text readable after language metadata changes and history deletion", async () => {
  const f = await fixture();
  const [source] = await f.db.select().from(entries).where(eq(entries.id, f.source));
  await f.db.update(entries).set({ lang: "de" }).where(eq(entries.id, f.source));
  expect(await readNushiAnswer(f.db, f.answer.id)).toMatchObject({ hidden: false, sourcesChanged: true });
  await edit(f);
  expect(await editEntry(f.db, "nushi-owner", f.source, { title: source.title, body: source.body, lang: source.lang }, { now: new Date(source.createdAt.getTime() + 7_200_000) })).toMatchObject({ ok: true });
  await f.db.update(entryRevisions).set({ deletedAt: new Date() }).where(eq(entryRevisions.entryId, f.source));
  expect(await readNushiAnswer(f.db, f.answer.id)).toMatchObject({ hidden: false, sourcesChanged: true });
});

it("reconstructs the original material for a consented report on a stale answer", async () => {
  const { reportNushi } = await import("~/lib/nushi-reports.server");
  const { nushiReports } = await import("~/lib/db/schema");
  const f = await fixture();
  await edit(f); await edit(f, f.topic);
  expect(await reportNushi(f.db, "nushi-follower", { answerId: f.answer.id, kind: "error", reason: "wrong_post", note: "Review the original evidence.", consent: true })).toBe(true);
  const [report] = await f.db.select().from(nushiReports);
  expect(JSON.stringify(report.evidence)).not.toContain("Updated timing.");
  expect(JSON.stringify(report.evidence)).toContain(f.answer.answer.citations[0].original.quote);
});

it.each(["translation", "language"])("refuses error evidence when the original %s cannot be reconstructed", async kind => {
  const { reportNushi } = await import("~/lib/nushi-reports.server");
  const { nushiReports } = await import("~/lib/db/schema");
  const f = await nushiFixture();
  const [source] = await f.db.select().from(entries).where(eq(entries.id, f.source));
  await f.db.update(entries).set({ lang: "ja", title: null }).where(eq(entries.id, f.source));
  await f.db.insert(translations).values({ entryId: f.source, lang: "en", text: "A supplied orchard translation.", sourceHash: source.sourceHash, kind: "primary", field: "body", flags: [] });
  await processNushiRequest(f.db, f.request.id);
  const [answer] = await f.db.select().from(nushiAnswers);
  expect(answer.scope.materialIndex.some(item => item.translation)).toBe(true);
  if (kind === "translation") await f.db.update(translations).set({ text: "Corrected translation." }).where(eq(translations.entryId, f.source));
  else await f.db.update(entries).set({ lang: "de" }).where(eq(entries.id, f.source));
  expect(await reportNushi(f.db, "nushi-follower", { answerId: answer.id, kind: "error", reason: "wrong_post", note: "Review old evidence.", consent: true })).toBe("evidence_unavailable");
  expect(await f.db.select().from(nushiReports)).toHaveLength(0);
  expect(await reportNushi(f.db, "nushi-follower", { answerId: answer.id, kind: "moderation", reason: "other", note: "Review this answer.", consent: false })).toBe(true);
  expect((await f.db.select().from(nushiReports))[0].evidence).toBeNull();
});

async function fixtureWithView() {
  const f = await nushiFixture();
  const reply = await createReply(f.db, "nushi-follower", f.source, { body: "Orchard review could wait until harvest.", lang: "en" });
  if (!reply.ok) throw new Error(reply.error);
  vi.spyOn(literalSearch, "findLiteral").mockResolvedValue([f.source, reply.id].map(id => ({ id, threadId: f.source })) as Awaited<ReturnType<typeof literalSearch.findLiteral>>);
  vi.spyOn(semanticSearch, "findSimilar").mockResolvedValue([]);
  const citations = [{ sourceId: `e-${f.source}-body`, quote: "The orchard plan needs public review." },
    { sourceId: `e-${reply.id}-body`, quote: "Orchard review could wait until harvest." }];
  const readings = [
    { kind: "source", text: "The posts differ on timing.", citations },
    { kind: "view", text: "I favor an earlier review.", citations },
  ];
  await processNushiRequest(f.db, f.request.id, { completer: { ...resolveNushiCompleter(), async complete(req) {
    expect(JSON.parse(req.user)).toMatchObject({ allowView: true, coverage: { distinctAuthors: 2, replyEdges: 1 } });
    return { text: JSON.stringify({ status: "answered", readings }), inputTokens: 1, outputTokens: 1 };
  } } });
  const [answer] = await f.db.select().from(nushiAnswers);
  const [job] = await f.db.select().from(jobs).where(eq(jobs.dedupeKey, `nushi-translation:${answer.id}:ja`));
  return { f, answer, reply, job };
}

it("saves and shows only the source translation when the view translation fails verification", async () => {
  const { f, answer, job } = await fixtureWithView();
  const source = "投稿によって時期の見方が異なります。";
  const translate = vi.fn<ReturnType<typeof shortFields.nushiReadingTranslator>>(async request =>
    request.nushiReading === "view" ? null : source);
  vi.spyOn(shortFields, "nushiReadingTranslator").mockReturnValue(translate);
  await createNushiTranslationHandlers().translate_nushi(job, { db: f.db, now: new Date() });
  expect(translate.mock.calls.map(([request]) => request.nushiReading)).toEqual(["source", "view"]);
  expect(await f.db.select().from(nushiTranslations)).toMatchObject([{ answerId: answer.id, lang: "ja", readings: [source] }]);
  const translated = (await readNushiAnswer(f.db, answer.id, "ja"))!;
  expect(translated).toMatchObject({ hidden: false, translated: true, answer: { readings: [{ kind: "source", text: source }] } });
  expect(nushiBody(translated)).not.toContain("I favor");
  expect(await readNushiAnswer(f.db, answer.id)).toMatchObject({ answer: { readings: [{ kind: "source" }, { kind: "view" }] } });
  await f.db.update(nushiTranslations).set({ readings: ["  "] });
  expect(await readNushiAnswer(f.db, answer.id, "ja")).toMatchObject({ answer: { readings: [answer.answer.readings[0]] } });
});

it("keeps a cited take distinct through translation, reports, Markdown and source edits", async () => {
  const { f, answer, reply, job } = await fixtureWithView();
  const original = (await readNushiAnswer(f.db, answer.id))!;
  expect(nushiBody(original)).toContain("[Nushi's view] I favor an earlier review. [1] [2]");
  expect(renderToStaticMarkup(createElement(NushiAnswer, { answer: original }))).toContain('data-nushi-reading-kind="view"');
  for (const [reporter, reason] of [["nushi-owner", "view_misattributed"], ["nushi-caller", "unsupported_fact"], ["nushi-follower", "translation_changed_meaning"]]) {
    const report = { answerId: answer.id, kind: "error", reason, note: "" };
    expect(await reportNushi(f.db, reporter, { ...report, consent: false })).toBe(false);
    expect(await reportNushi(f.db, reporter, { ...report, consent: true })).toBe(true);
  }
  const reports = await f.db.select().from(nushiReports);
  expect(reports).toHaveLength(3);
  for (const report of reports) expect(report.evidence).toMatchObject({ answer: { readings: [{ kind: "source" }, { kind: "view" }] } });
  await createNushiTranslationHandlers().translate_nushi(job, { db: f.db, now: new Date() });
  const translated = (await readNushiAnswer(f.db, answer.id, "ja"))!;
  expect(nushiBody(translated)).toContain("[Nushi's view] \\[ja] I favor");
  const [saved] = await f.db.select().from(nushiTranslations);
  for (const missing of [[], [""], [" "]]) {
    await f.db.update(nushiTranslations).set({ readings: [saved.readings[0], ...missing] });
    const partial = (await readNushiAnswer(f.db, answer.id, "ja"))!;
    expect(partial).toMatchObject({ hidden: false, answer: { readings: [{ text: saved.readings[0] }] } });
    expect(nushiBody(partial)).not.toContain("I favor");
  }
  await f.db.update(nushiTranslations).set({ readings: saved.readings });
  await edit({ ...f, answer }, reply.id);
  for (const flag of [true, false]) {
    await f.db.update(nushiAnswers).set({ sourcesChanged: flag });
    for (const lang of ["en", "ja"] as const) {
      const current = (await readNushiAnswer(f.db, answer.id, lang))!;
      expect(current).toMatchObject({ hidden: false, sourcesChanged: true, answer: { readings: [{ kind: "source" }] } });
      const html = renderToStaticMarkup(createElement(NushiAnswer, { answer: current }));
      expect(html).toContain("data-nushi-stale");
      expect(html).not.toContain("I favor");
      expect((await nushiMarkdownBlocks(f.db, f.topic, [f.topic], lang)).join("\n")).not.toContain("I favor");
    }
  }
  await f.db.update(nushiAnswers).set({ answer: { ...answer.answer, readings: answer.answer.readings.slice(1) } });
  expect(await readNushiAnswer(f.db, answer.id)).toMatchObject({ hidden: true, reason: "source_changed" });
});
