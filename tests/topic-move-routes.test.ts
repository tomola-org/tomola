import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createTopic } from "~/lib/entries.server";
import { ensureLanguageVillages, topicVillage } from "~/lib/villages.server";
import { action, loader } from "~/routes/topic-move";
import { setupRouteHarness, type RouteHarness } from "./helpers/route-harness";

let h: RouteHarness;
const author = "zmove_writer";
const other = "zmove_reader";
beforeAll(async () => {
  vi.stubEnv("VILLAGES", "1");
  h = await setupRouteHarness();
  await ensureLanguageVillages(h.db);
  for (const handle of [author, other]) await h.signIn(handle, { homeArea: "en" });
});
beforeEach(() => { vi.stubEnv("VILLAGES", "1"); });
afterAll(() => { h.restore(); vi.unstubAllEnvs(); });

async function topic(body: string) {
  const created = await createTopic(h.db, h.ids[author], { body, lang: "en" });
  if (!created.ok) throw new Error(created.error);
  const id = created.id;
  const path = `/t/${id}/move`;
  const params = { id: String(id) };
  const read = (as?: string) => loader(h.args(h.request(path, { as }), params));
  const { version } = await read(author);
  const post = (as: string, fields: Record<string, string | string[]> = {}, headers?: Record<string, string>) =>
    h.outcome(() => action(h.args(h.request(path, { as, form: { confirm: "1", version, village: "en", ...fields }, headers }), params)));
  return { id, read, post };
}

it("requires a same-origin confirmation of exactly one destination by the author", async () => {
  const { id, read, post } = await topic("A post for the author alone to move.");
  expect(await h.outcome(() => read(other))).toMatchObject({ status: 404 });
  expect(await post(other)).toMatchObject({ status: 403 });
  expect(await post(author, {}, { origin: "https://elsewhere.example" })).toMatchObject({ status: 403 });
  expect(await post(author, { confirm: "" })).toMatchObject({ status: 400 });
  expect(await post(author, { village: ["en", "ja"] })).toMatchObject({ status: 400 });
  expect(await post(author, { village: "unavailable" })).toMatchObject({ status: 400, value: { data: { error: "village_required" } } });
  expect((await topicVillage(h.db, id))?.slug).toBe(`@${author}`);
  expect(await post(author)).toMatchObject({ status: 303, location: `/t/${id}` });
  expect((await topicVillage(h.db, id))?.slug).toBe("en");
  expect(await post(author, { village: `@${author}` })).toMatchObject({ status: 409, value: { data: { error: "conflict" } } });
  expect((await topicVillage(h.db, id))?.slug).toBe("en");
});

it("closes both routes when villages are switched off while the move form is open", async () => {
  const { id, read, post } = await topic("A post that stays in place.");
  vi.stubEnv("VILLAGES", "");
  expect(await h.outcome(() => read())).toMatchObject({ status: 404 });
  expect(await post(author)).toMatchObject({ status: 404 });
  expect((await topicVillage(h.db, id))?.slug).toBe(`@${author}`);
});
