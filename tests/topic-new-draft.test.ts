import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { drafts, entries, profiles } from "~/lib/db/schema";
import { DRAFT_RATE_LIMIT, MEMBER_RATE_LIMITS, hitMemberLimit, hitRateLimit } from "~/lib/rate-limit.server";
import { setupRouteHarness, type RouteHarness } from "./helpers/route-harness";
import { renderInRouter } from "./helpers/render-in-router";
import { routeElement } from "./helpers/route-fixtures";

let h: RouteHarness;
beforeAll(async () => { h = await setupRouteHarness(); await h.signIn("drafter", { homeArea: "en" }); await h.signIn("limited"); await h.signIn("preview_new", { homeArea: "en" }); });
afterAll(() => h.restore());
async function save(as: string, form: Record<string, string> = { intent: "draft", body: "Private reviewed content" }, headers?: Record<string, string>) {
  const { action } = await import("~/routes/topic-new");
  return h.outcome(() => action(h.args(h.request("/t/new", { as, form, headers }))));
}
it("saves an unsigned editor draft with parsed frontmatter without consuming publication allowance", async () => {
  const res = await save("drafter", { intent: "draft", body: "---\ntitle: Reviewed title\nlang: en\n---\nPrivate reviewed content" });
  expect(res).toMatchObject({ status: 302, location: expect.stringMatching(/^\/drafts\/\d+\?saved=1$/) });
  const [stored] = await h.db.select().from(drafts).where(eq(drafts.authorId, h.ids.drafter));
  expect(stored).toMatchObject({ kind: "topic", title: "Reviewed title", body: "Private reviewed content", lang: "en" });
  // Topic allowance is separate from draft allowance.
  const publication = await hitMemberLimit(h.db, "topic", h.ids.drafter);
  expect(publication.remaining).toBe(MEMBER_RATE_LIMITS.topic.limit - 1);
});
it("renders the saved introduction checkbox and uses its current state on save and publication", async () => {
  const { action, loader, default: DraftPage } = await import("~/routes/draft");
  const as = "intro_drafter";
  const owner = await h.signIn(as, { homeArea: "en" });
  const values = { lang: "en", body: "An introduction in progress" };
  const created = await save(as, { ...values, intro: "1", intent: "draft" });
  expect(created.status).toBe(302);
  const [draft] = await h.db.select().from(drafts).where(eq(drafts.authorId, owner));
  expect(draft.asIntroduction).toBe(true);
  const path = `/drafts/${draft.id}`;
  const params = { id: String(draft.id) };
  const loaderData = await loader(h.args(h.request(path, { as }), params));
  const html = await renderInRouter(() => routeElement(DraftPage, { loaderData, params }), path);
  expect(html).toMatch(/name="intro"[^>]*checked/);
  const submit = (form: Record<string, string>) => h.outcome(() => action(h.args(h.request(path, { as, form: { ...values, ...form } }), params)));
  expect(await submit({ version: "1", intent: "save" })).toMatchObject({ status: 200 });
  expect((await loader(h.args(h.request(path, { as }), params))).draft.asIntroduction).toBe(false);
  expect(await save(as, { ...values, intent: "draft", intro: "1", fromDraft: params.id, fromDraftVersion: "2" })).toMatchObject({ location: created.location });
  expect((await loader(h.args(h.request(path, { as }), params))).draft.asIntroduction).toBe(true);
  expect(await submit({ version: "3", intent: "publish" })).toMatchObject({ status: 302 });
  expect(await h.db.select().from(entries).where(eq(entries.authorId, owner))).toMatchObject([{ asIntroduction: false }]);
  expect((await h.db.select().from(profiles).where(eq(profiles.userId, owner)))[0].introEntryId).toBeNull();
});

it("uses the shared draft allowance and returns the typed values when limited", async () => {
  for (let i = 0; i < DRAFT_RATE_LIMIT.limit; i++) await hitRateLimit(h.db, { key: `draft:member:${h.ids.limited}`, ...DRAFT_RATE_LIMIT });
  const res = await save("limited");
  expect(res).toMatchObject({ status: 429, value: { data: { error: "rate_limited", values: { body: "Private reviewed content" } } } });
});
it("retains input after invalid draft choices and enforces same-origin and writer gates", async () => {
  expect(await save("drafter", { intent: "draft", body: "Keep this", lang: "invalid" })).toMatchObject({ status: 400, value: { data: { error: "invalid_lang" } } });
  expect(await save("drafter", undefined, { origin: "https://foreign.example" })).toMatchObject({ status: 403 });
  await h.db.update(profiles).set({ suspendedUntil: new Date(Date.now() + 60_000) }).where(eq(profiles.userId, h.ids.drafter));
  expect(await save("drafter")).toMatchObject({ status: 302, location: "/suspended" });
});

it("creates a marked draft from a native topic preview POST", async () => {
  const res = await save("preview_new", { ownerId: h.ids.preview_new, intent: "preview", title: "Previewed topic", body: "A private article", lang: "en" });
  expect(res).toMatchObject({ status: 302, location: expect.stringMatching(/^\/drafts\/\d+\/preview$/) });
  const [stored] = await h.db.select().from(drafts).where(eq(drafts.authorId, h.ids.preview_new));
  expect(stored).toMatchObject({ kind: "topic", title: "Previewed topic", body: "A private article", previewedAt: expect.any(Date) });
});
