import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { entries, profiles, rateLimits, user, villages, villageTranslations } from "~/lib/db/schema";
import { DELETED_MEMBER_EMAIL, DELETED_MEMBER_ID } from "~/lib/deleted-member";
import { ensurePersonalVillage } from "~/lib/personal-villages.server";
import { MAX_QUERY_LENGTH } from "~/lib/search";
import * as search from "~/lib/search.server";
import * as combined from "~/lib/combined-search.server";
import { villageName } from "~/lib/village-name";
import { villageSourceHash } from "~/lib/village-translations.server";
import Search, { loader } from "~/routes/search";
import en from "../messages/en.json";
import { jsonMessages } from "./helpers/messages-json";
import { renderInRouter } from "./helpers/render-in-router";
import { routeElement } from "./helpers/route-fixtures";
import { setupRouteHarness, type RouteHarness } from "./helpers/route-harness";
import { setTestMessages } from "./stubs/paraglide-messages";

let h: RouteHarness;
const member = "scopereader";
let personal: string, open: string, invite: string, closed: string, ended: string, orphan: string, unnamed: string;
beforeAll(async () => {
  setTestMessages(jsonMessages());
  vi.stubEnv("PUBLIC_READING", "1");
  vi.stubEnv("VILLAGES", "1");
  h = await setupRouteHarness();
  await h.signIn(member, { homeArea: "en", readLangs: ["en"] });
  const owner = await h.signIn("scopeowner");
  await h.db.update(profiles).set({ suspendedUntil: new Date(Date.now() + 60_000) }).where(eq(profiles.userId, owner));
  personal = (await ensurePersonalVillage(h.db, owner)).id;
  ended = (await ensurePersonalVillage(h.db, await h.signIn("retiredowner"))).id;
  await h.db.update(villages).set({ endedAt: new Date() }).where(eq(villages.id, ended));
  const rows = await h.db.insert(villages).values([
    { slug: "scopeopen", name: "幾何学", kind: "open", sourceLang: "ja" },
    { slug: "scopeinvite", name: "Guest circle", kind: "invite_public" },
    { slug: "scopeclosed", name: "Invisible circle", kind: "closed" },
    { kind: "personal", ownerId: "missing-profile" },
    { kind: "open", name: "No address" },
  ]).returning();
  [open, invite, closed, orphan, unnamed] = rows.map(row => row.id);
  await h.db.insert(villageTranslations).values({
    villageId: open, lang: "en", name: "Geometry", state: "ready", sourceHash: villageSourceHash(rows[0]),
  });
  await h.db.insert(entries).values([open, invite, personal].map(villageId => ({
    authorId: owner, kind: "topic", lang: "en", villageId, body: "compass", title: villageId,
  })));
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => { h.restore(); setTestMessages(); vi.unstubAllEnvs(); });

const load = (scope: string, as?: string, query = "compass", suffix = "") =>
  loader(h.args(h.request(`/search?lang=en&rl=1&village=${encodeURIComponent(scope)}&q=${encodeURIComponent(query)}${suffix}`, { as })));
async function screen(scope: string, as?: string, query?: string) {
  const data = await load(scope, as, query);
  if ("data" in data) throw new Error("Expected a successful response");
  const html = await renderInRouter(() => routeElement(Search, { loaderData: data }), "/search");
  return { data, html };
}

it("makes inaccessible and malformed scopes indistinguishable from missing ones, without running a global search", async () => {
  const run = vi.spyOn(combined, "screenSearch");
  for (const as of [undefined, member]) {
    const missing = await screen("absent", as);
    expect(missing.data).toMatchObject({ state: "results", hits: [], members: [], villages: [], next: null, paginated: false });
    expect(missing.html).toContain(en.search_village_unavailable);
    expect(missing.html).toContain(en.search_clear_village);
    expect(missing.html).toContain('href="/search?lang=en&amp;rl=1&amp;q=compass"');
    expect(missing.html).not.toMatch(/name="village"|search\.md|Invisible circle|scopeowner/);
    const forbidden = ["scopeclosed", closed, unnamed, orphan, ended, "@retiredowner", "a".repeat(129), "scope\0open", "scope\nopen"];
    if (!as) forbidden.push("scopeowner", "@scopeowner", personal);
    for (const value of forbidden) expect(await screen(value, as), value).toEqual(missing);
    vi.stubEnv("VILLAGES", "0");
    try {
      for (const scope of ["scopeopen", personal]) expect(await screen(scope, as)).toEqual(missing);
    } finally { vi.stubEnv("VILLAGES", "1"); }
  }
  expect(run).not.toHaveBeenCalled();
});

it("limits posts to the selected village, with translated names and a separate form value", async () => {
  for (const as of [undefined, member]) {
    for (const value of ["SCOPEOPEN", open, "scopeinvite", invite, ...(as ? ["@ScopeOwner", "scopeowner", personal] : [])]) {
      const { data, html } = await screen(` ${value} `, as);
      const id = ["SCOPEOPEN", open].includes(value) ? open : ["scopeinvite", invite].includes(value) ? invite : personal;
      expect(data.hits.map(hit => hit.title.text)).toEqual([id]);
      expect(data).toMatchObject({ members: [], villages: [] });
      expect(html).toContain(`name="village" value="${value}"`);
      expect(html).toContain("Searching in:");
      expect(html).toContain(id === open ? '<bdi dir="auto" lang="en" title="幾何学">Geometry</bdi>' : id === invite ? "Guest circle" : "@scopeowner");
      expect(html).toContain(en.search_clear_village);
      expect(html).not.toContain("/search.md");
    }
  }
});

it("prefers a readable shared slug while @ addresses only the personal village", async () => {
  const owner = await h.signIn("samescope");
  await ensurePersonalVillage(h.db, owner);
  await h.db.insert(villages).values({ kind: "open", slug: "samescope", name: "Shared scope" });
  for (const as of [undefined, member]) expect((await screen("samescope", as, "")).html).toContain("Shared scope");
  expect((await screen("@samescope", undefined, "")).html).toContain(en.search_village_unavailable);
  expect((await screen("@samescope", member, "")).html).toContain("@samescope");
});

it("uses the interface language for a language village with no stored name", async () => {
  const [japanese] = await h.db.insert(villages).values({
    kind: "open", system: true, slug: "ja", name: "", language: "ja", sourceLang: null,
  }).returning();
  const { data, html } = await screen("ja", member, "");
  const name = villageName(japanese);
  expect(name.trim()).not.toBe("");
  expect(data.villageScope).toMatchObject({ value: "ja", name, lang: undefined });
  expect(html).toContain(`<bdi dir="auto">${name}</bdi>`);
});

it("shows a personal village owner's display name only to members", async () => {
  const owner = await h.signIn("namedowner");
  await h.db.update(profiles).set({ displayName: "River Stone" }).where(eq(profiles.userId, owner));
  const { id } = await ensurePersonalVillage(h.db, owner);
  const missing = await screen("absent");
  for (const value of ["@namedowner", "namedowner", id]) {
    const { data, html } = await screen(value, member);
    expect(data.villageScope).toEqual({ value, name: "River Stone" });
    expect(html).toContain('<bdi dir="auto">River Stone</bdi>');
    expect(await screen(value)).toEqual(missing);
  }
});

it("rejects a personal village bound to the deleted identity even with a stray profile", async () => {
  await h.db.insert(user).values({ id: DELETED_MEMBER_ID, email: DELETED_MEMBER_EMAIL, name: "" });
  await h.db.insert(profiles).values({ userId: DELETED_MEMBER_ID, handle: "stray", handleKey: "stray", homeArea: "en" });
  const { id } = await ensurePersonalVillage(h.db, DELETED_MEMBER_ID);
  const missing = await screen("absent", member, "");
  for (const value of ["@stray", id]) expect(await screen(value, member, "")).toEqual(missing);
});

it("resolves the empty form for free and checks input, cursors and quota before any nonempty lookup", async () => {
  const key = eq(rateLimits.key, `member:search:${h.ids[member]}`);
  await h.db.delete(rateLimits).where(key);
  const start = await screen("scopeopen", member, " ");
  expect(start.data.state).toBe("start");
  expect(start.html).toContain('name="village" value="scopeopen"');
  expect(start.html).toContain("Geometry");
  expect(start.html).toContain('href="/search?lang=en&amp;rl=1"');
  const missing = await screen("missing", member, "");
  expect(missing.data.state).toBe("start");
  expect(missing.html).toContain(en.search_village_unavailable);
  expect(missing.html).not.toContain('name="village"');
  expect(await h.db.select().from(rateLimits).where(key)).toEqual([]);
  await load("scopeopen", member);
  await h.db.update(rateLimits).set({ count: 60 }).where(key);
  const resolve = vi.spyOn(search, "resolveSearchVillage");
  for (const suffix of ["&after=invalid", "&villageAfter=name:valid"]) {
    expect(await h.outcome(() => load("scopeopen", member, "compass", suffix))).toMatchObject({ status: 400 });
  }
  for (const [query, state, status] of [["a\0b", "invalid", 400], ["x".repeat(MAX_QUERY_LENGTH + 1), "too_long", 400], ["compass", "rate_limited", 429]] as const) {
    const response = await load("scopeopen", member, query);
    expect(response).toMatchObject({ init: { status }, data: { state } });
    if (!("data" in response)) throw new Error("Expected an error response");
    const html = await renderInRouter(() => routeElement(Search, { loaderData: response.data }), "/search");
    expect(html).not.toMatch(/Geometry|scopeopen|name="village"/);
  }
  expect(resolve).not.toHaveBeenCalled();
});
