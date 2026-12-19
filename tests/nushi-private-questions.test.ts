import { afterEach, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { nushiFixture } from "./helpers/nushi";
import { createReply } from "~/lib/entries.server";
import { personalVillage } from "~/lib/personal-villages.server";
import { aiQuestionReports, drafts, entries, llmUsage, villages } from "~/lib/db/schema";
import { askPostQuestion, handlePrivateQuestion } from "~/lib/post-ask-ai.server";
import { privateQuestionMaterials } from "~/lib/ai-question-materials.server";
import { writePostAiMaterial } from "~/lib/post-ai-materials.server";
import { changeVillageAiMaterial } from "~/lib/village-ai-materials.server";
import { verifyQuestionAnswerResult, verifyQuestionAnswer } from "~/lib/ai-question-answer.server";
import type { AiQuestionMaterials } from "~/lib/ai-question-materials.server";
import type { JsonCompleter } from "~/lib/llm/completion.server";

afterEach(() => vi.unstubAllEnvs());
const userId = "nushi-caller";
const request = () => new Request("http://localhost/ask/action", { method: "POST" });
const env = { POST_ASK_AI: "1", TRANSLATION_PRIMARY: "fake", EMBEDDING_ENGINE: "fake", VILLAGE_NUSHI: "1", VILLAGES: "1", PUBLIC_READING: "1" };
const options = { env, now: new Date(), clock: () => new Date() };

it("uses only current owner-authored public topics and supplements across villages with explicit opt-in", async () => {
  const f = await nushiFixture();
  const personal = (await personalVillage(f.db, "nushi-owner"))!;
  await f.db.update(villages).set({ nushiEnabled: true }).where(eq(villages.id, personal.id));
  const target = { kind: "village" as const, id: personal.id };
  await createReply(f.db, userId, f.source, { body: "OTHER_MEMBER_REPLY_MARKER", lang: "en" });
  await writePostAiMaterial(f.db, "nushi-owner", f.source, { body: "Orchard supplement with public details.", version: 0 });
  expect((await privateQuestionMaterials(f.db, target, "en", "orchard", options))?.sources).toEqual([]);
  await f.db.update(villages).set({ nushiCrossVillage: true }).where(eq(villages.id, personal.id));
  const materials = (await privateQuestionMaterials(f.db, target, "en", "orchard", options))!;
  const { collectNushiMaterials } = await import("~/lib/nushi-materials.server");
  const publicMaterials = await collectNushiMaterials(f.db, { villageId: personal.id, callerId: "nushi-owner", language: "en", callingPost: "orchard", includeVillageMaterial: true }, options);
  expect(publicMaterials.materials.sources.some(source => source.id.startsWith(`e-${f.source}-`))).toBe(false);
  expect(materials.sources).toEqual(expect.arrayContaining([expect.objectContaining({ id: `e-${f.source}-body` }), expect.objectContaining({ id: `m-${f.source}-1` })]));
  expect(materials.sources.every(s => s.authorId === "nushi-owner" && s.kind !== "reply")).toBe(true);
  const completer: JsonCompleter = { engine: "fake", model: "fake-question", async complete(req) {
    const source = JSON.parse(req.user).materials.find((s: { id: string }) => s.id === `e-${f.source}-body`);
    await f.db.update(entries).set({ villageId: personal.id }).where(eq(entries.id, f.source));
    return { text: JSON.stringify({ status: "answered", readings: [{ text: "The post addresses timing.", citations: [{ sourceId: source.id, quote: source.original }] }] }), inputTokens: 10, outputTokens: 10 };
  } };
  const result = await askPostQuestion(f.db, { userId, villageId: personal.id, question: "orchard", language: "en", request: request(), env, completer });
  expect(result.ok).toBe(false);
  if (!result.ok) expect(await result.response.json()).toEqual({ error: "unverified" });
});

it("shares private budgets and receipts, provides owner materials and keeps history transient", async () => {
  const queries: string[] = [];
  const f = await nushiFixture({ logger: { logQuery(query, params) { queries.push(JSON.stringify([query, params])); } } });
  vi.stubEnv("POST_ASK_AI", "1");
  const target = { kind: "village" as const, id: f.village.id };
  await changeVillageAiMaterial(f.db, { userId: "nushi-owner", scope: { operator: false, langs: [] } }, target.id,
    { intent: "save", version: 0, body: "The orchard schedule is a proposal for review.", reason: "other", note: "", enabled: false });
  const first = await askPostQuestion(f.db, { userId, villageId: target.id, language: "en", question: "PRIVATE_QUESTION_MARKER", request: request(), env });
  expect(first.ok).toBe(true);
  if (!first.ok) throw new Error("Missing answer");
  const completer: JsonCompleter = { engine: "fake", model: "fake-question", async complete(req) {
    const data = JSON.parse(req.user);
    expect(data.history).toHaveLength(1);
    expect(data.history[0].question).toBe("PRIVATE_QUESTION_MARKER");
    const source = data.materials.find((s: { id: string }) => s.id.startsWith("vm-"));
    return { text: JSON.stringify({ status: "answered", readings: [{ text: "The supplement describes the plan.", citations: [{ sourceId: source.id, quote: source.original }] }], questions: ["What time period does this cover?"] }), inputTokens: 10, outputTokens: 10 };
  } };
  const result = await askPostQuestion(f.db, { userId, villageId: target.id, language: "en", question: "PRIVATE_DRAFT_MARKER", request: request(), env, workshop: true, history: [{ question: "PRIVATE_QUESTION_MARKER", answer: first.response }], completer });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error("Workshop unavailable");
  expect(result.response.answer.citations[0]).toMatchObject({ kind: "material", sourceId: `vm-${target.id}-1` });
  expect(result.response.answer.questions).toHaveLength(1);
  expect((await f.db.select().from(llmUsage)).every(row => row.purpose === "ask")).toBe(true);
  expect(await f.db.select().from(aiQuestionReports)).toEqual([]);
  expect(await f.db.select().from(drafts)).toEqual([]);
  expect(queries.join("\n")).not.toMatch(/PRIVATE_QUESTION_MARKER|PRIVATE_DRAFT_MARKER/);
  const action = (payload: unknown) => handlePrivateQuestion(f.db, userId, target, "en", new Request("http://localhost/ask/action", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) }));
  expect((await action({ intent: "draft", question: "PRIVATE_DRAFT_MARKER", response: result.response })).status).toBe(400);
  expect((await action({ intent: "report", question: "PRIVATE_DRAFT_MARKER", response: result.response, consent: true })).status).toBe(200);
  expect(await f.db.select().from(aiQuestionReports)).toMatchObject([{ question: "PRIVATE_DRAFT_MARKER" }]);
  const draftResponse = await action({ intent: "draft", question: "PRIVATE_QUESTION_MARKER", response: first.response });
  expect(draftResponse.status).toBe(200);
  expect(await f.db.select().from(drafts)).toMatchObject([{ kind: "topic", body: "PRIVATE_QUESTION_MARKER", villageId: target.id }]);
});

it("rejects invented sources, arbitrary addresses and handles before bounding excessive citation counts", () => {
  const materials: AiQuestionMaterials = { sources: [{ id: "e-1-body", kind: "post", field: "body", author: "@writer", lang: "en", original: "A public passage.", href: "/t/1", sourceHash: "hash" }], scope: { sources: 1, replies: 0, truncated: false } };
  const reading = { text: "The post discusses this.", citations: [{ sourceId: "e-1-body", quote: "A public passage." }] };
  for (const [text, reason] of [["Visit www.example.invalid.", "unexpected_url"], ["@unknown agrees.", "unknown_author"]]) {
    expect(verifyQuestionAnswerResult(JSON.stringify({ status: "answered", readings: [{ ...reading, text }] }), materials)).toMatchObject({ ok: false, reason });
  }
  const readings = Array.from({ length: 6 }, () => reading);
  expect(verifyQuestionAnswer(JSON.stringify({ status: "answered", readings }), materials)?.readings).toHaveLength(4);
  expect(verifyQuestionAnswer(JSON.stringify({ status: "answered", readings: [...readings, { ...reading, citations: [{ sourceId: "history-1", quote: "A public passage." }] }] }), materials)).toBeNull();
});

it("offers eligible reply or topic destinations for members outside a village, without bypassing posting rights", async () => {
  const f = await nushiFixture();
  const { questionDraftDestination } = await import("~/lib/post-ask-ai.server");
  const { villageMembers } = await import("~/lib/db/schema");
  const personal = (await personalVillage(f.db, "nushi-owner"))!;
  await f.db.update(villages).set({ nushiEnabled: true, nushiCrossVillage: true }).where(eq(villages.id, personal.id));
  const response = { answer: { status: "not_confirmed" as const, askPerson: true, readings: [], citations: [] } };
  expect(await questionDraftDestination(f.db, "nushi-owner", { kind: "village", id: personal.id }, response)).toMatchObject({ kind: "topic", village: "@znushi_owner" });
  expect(await questionDraftDestination(f.db, userId, { kind: "village", id: personal.id }, response)).toMatchObject({ kind: "topic", prefix: "@znushi_owner\n\n" });
  await f.db.update(entries).set({ villageId: personal.id }).where(eq(entries.id, f.source));
  expect(await questionDraftDestination(f.db, userId, { kind: "village", id: personal.id }, response)).toMatchObject({ kind: "reply", threadId: f.source, label: "Orchard evidence" });
  await f.db.delete(villageMembers).where(eq(villageMembers.userId, userId));
  expect(await questionDraftDestination(f.db, userId, { kind: "village", id: f.village.id }, response)).toEqual({ kind: "topic", prefix: "", label: "" });
});

it("rejects private history from another target and stops using a shelf hidden while generating", async () => {
  const f = await nushiFixture();
  const { villageAiMaterials } = await import("~/lib/db/schema");
  const first = await askPostQuestion(f.db, { userId, topicId: f.topic, question: "OTHER_TARGET_HISTORY", language: "en", request: request(), env });
  if (!first.ok) throw new Error("Initial answer missing");
  await changeVillageAiMaterial(f.db, { userId: "nushi-owner", scope: { operator: false, langs: [] } }, f.village.id,
    { intent: "save", version: 0, body: "The orchard shelf documents the proposed schedule.", reason: "other", note: "", enabled: false });
  const completer: JsonCompleter = { engine: "fake", model: "fake-question", async complete(req) {
    const input = JSON.parse(req.user);
    expect(input.history).toEqual([]);
    const shelf = input.materials.find((source: { id: string }) => source.id.startsWith("vm-"));
    expect(shelf).toBeDefined();
    await f.db.update(villageAiMaterials).set({ hiddenAt: new Date() }).where(eq(villageAiMaterials.villageId, f.village.id));
    return { text: JSON.stringify({ status: "answered", readings: [{ text: "The shelf describes the schedule.", citations: [{ sourceId: shelf.id, quote: shelf.original }] }] }), inputTokens: 10, outputTokens: 10 };
  } };
  const answer = await askPostQuestion(f.db, { userId, villageId: f.village.id, question: "orchard schedule", language: "en", request: request(), env, completer, history: [{ question: "OTHER_TARGET_HISTORY", answer: first.response }] });
  expect(answer.ok).toBe(false);
  if (!answer.ok) expect(await answer.response.json()).toEqual({ error: "unverified" });
});

it("excludes hidden or closed owner topics and refuses a personal target after its owner leaves", async () => {
  const f = await nushiFixture();
  const { endPersonalVillage } = await import("~/lib/personal-villages.server");
  const personal = (await personalVillage(f.db, "nushi-owner"))!;
  await f.db.update(villages).set({ nushiEnabled: true, nushiCrossVillage: true }).where(eq(villages.id, personal.id));
  const target = { kind: "village" as const, id: personal.id };
  const getSources = async () => (await privateQuestionMaterials(f.db, target, "en", "orchard", options))?.sources;
  await f.db.update(entries).set({ hiddenAt: new Date() }).where(eq(entries.id, f.source));
  expect(await getSources()).toEqual([]);
  const [closed] = await f.db.insert(villages).values({ kind: "closed", slug: "closed-shelf-test" }).returning();
  await f.db.update(entries).set({ hiddenAt: null, villageId: closed.id }).where(eq(entries.id, f.source));
  expect(await getSources()).toEqual([]);
  await endPersonalVillage(f.db, "nushi-owner", new Date());
  expect(await getSources()).toBeUndefined();
});
