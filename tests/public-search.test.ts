import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { EMBEDDING_DIM, entries, entryEmbeddings, profiles, rateLimits, translations, villages } from "~/lib/db/schema";
import * as llm from "~/lib/llm/index.server";
import { createFakeEmbeddingEngine } from "~/lib/llm/engines/fake-embedding.server";
import { m } from "~/paraglide/messages.js";
import Search, { headers, loader } from "~/routes/search";
import { getMd, parseBlocks } from "./helpers/md";
import { renderInRouter } from "./helpers/render-in-router";
import { routeElement } from "./helpers/route-fixtures";
import { setupRouteHarness, type RouteHarness } from "./helpers/route-harness";

vi.mock("~/paraglide/messages.js", async () => ({ m: (await import("./helpers/messages-json")).jsonMessages() }));

let h: RouteHarness;
let authorId: string;
beforeAll(async () => {
  vi.stubEnv("PUBLIC_READING", "1");
  vi.stubEnv("TRUSTED_PROXY_HOPS", "1");
  h = await setupRouteHarness();
  authorId = await h.signIn("public_seeker", { homeArea: "en", readLangs: ["en"] });
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => { h.restore(); vi.unstubAllEnvs(); });

const load = (path: string, as?: string, ip?: string) =>
  loader(h.args(h.request(path, { as, headers: ip ? { "x-forwarded-for": ip } : {} })));
async function page(path: string, as?: string) {
  const result = await load(path, as);
  if ("data" in result) throw new Error("Expected a successful search");
  return result;
}

it("finds only readable posts, replies and selected translations without embedding or exposing member results", async () => {
  const embed = vi.spyOn(llm, "embed");
  const [closed] = await h.db.insert(villages).values({ name: "Closed", kind: "closed", description: "" }).returning();
  const topic = { kind: "topic", authorId, lang: "ja", title: "Unrelated", body: "public_seeker", sourceHash: "current" };
  const [visible, hidden, deleted, , translated, suppressed] = await h.db.insert(entries).values([
    topic, { ...topic, hiddenAt: new Date() }, { ...topic, deletedAt: new Date() }, { ...topic, villageId: closed.id },
    { ...topic, body: "Original" }, { ...topic, body: "Another original" },
  ]).returning();
  const [reply] = await h.db.insert(entries).values([visible, hidden, deleted].map(({ id }) => ({
    kind: "reply", threadId: id, parentId: null, authorId, lang: "ja", body: "public_seeker",
  }))).returning();
  await h.db.insert(translations).values([
    { entryId: translated.id, field: "body", lang: "en", kind: "human", text: "public_seeker" },
    { entryId: suppressed.id, field: "body", lang: "en", kind: "primary", sourceHash: "current", flags: ["untranslated"], text: "public_seeker hidden translation" },
    { entryId: suppressed.id, field: "body", lang: "fr", kind: "human", text: "public_seeker French" },
  ]);
  const path = "/search?q=public_seeker&lang=en";
  const result = await page(path);
  expect(result.members).toEqual([]);
  expect(result.hits.map(hit => hit.id).sort()).toEqual([visible.id, reply.id, translated.id].sort());
  expect(result.hits.find(hit => hit.id === translated.id)?.match?.source).toBe("translation");
  expect(JSON.stringify(result)).not.toContain("hidden translation");
  const html = await renderInRouter(() => routeElement(Search, { loaderData: result }), path);
  expect(html).not.toMatch(/href="\/(?:u\/|search\.(?:md|txt)|mcp|api)/);
  for (const ext of ["md", "txt"]) expect((await getMd(h, `/search.${ext}?q=public_seeker`)).status).toBe(401);
  expect(embed).not.toHaveBeenCalled();
  expect((await page(path, "public_seeker")).members).toHaveLength(1);
  expect(embed).toHaveBeenCalledTimes(1);
});

it("counts searches per IP for five minutes in memory and returns the usual retry response", async () => {
  const ip = "192.0.2.53";
  const run = (address = ip) => load("/search?q=iplimit", undefined, address);
  await load("/search", undefined, ip);
  for (let i = 0; i < 30; i++) expect(await run()).toMatchObject({ state: "results" });
  const limited = await run();
  expect(limited).toMatchObject({ init: { status: 429 }, data: { state: "rate_limited", hits: [], members: [] } });
  if (!("data" in limited)) throw new Error("Expected a retry response");
  const response = headers({ loaderHeaders: new Headers(limited.init?.headers) } as never);
  expect(response.get("X-RateLimit-Limit")).toBe("30");
  expect(Number(response.get("Retry-After"))).toBeGreaterThan(0);
  expect(Number(response.get("Retry-After"))).toBeLessThanOrEqual(300);
  expect(response.get("Cache-Control")).toBe("private, no-store");
  expect(response.get("X-Robots-Tag")).toBe("noindex");
  expect(await run("192.0.2.54")).toMatchObject({ state: "results" });
  expect(await load("/search?q=iplimit", "public_seeker", ip)).toMatchObject({ state: "results" });
  expect(JSON.stringify(await h.db.select().from(rateLimits))).not.toContain(ip);
});

it("rejects invalid query characters for guests and members without searching", async () => {
  const embed = vi.spyOn(llm, "embed");
  for (const as of [undefined, "public_seeker"]) {
    const path = "/search?q=before%00after";
    const result = await load(path, as);
    expect(result).toMatchObject({ init: { status: 400 }, data: { state: "invalid", hits: [] } });
    if (!("data" in result)) throw new Error("Expected an invalid query response");
    const html = await renderInRouter(() => routeElement(Search, { loaderData: result.data }), path);
    expect(html).toContain('role="alert"');
    expect(html).not.toContain("\0");
  }
  expect(embed).not.toHaveBeenCalled();
});

it("keeps signed-in readers subject to the normal registration and consent gate", async () => {
  const id = await h.signIn("needs_consent");
  await h.db.update(profiles).set({ trialConsentAt: null, trialConsentVersion: null }).where(eq(profiles.userId, id));
  const embed = vi.spyOn(llm, "embed");
  expect(await h.outcome(() => load("/search?q=public", "needs_consent"))).toMatchObject({ status: 302, location: expect.stringMatching(/^\/onboarding/) });
  expect(embed).not.toHaveBeenCalled();
});

it("allows a suspended reader the same read access as other member pages", async () => {
  const id = await h.signIn("suspended_reader");
  await h.db.update(profiles).set({ suspendedUntil: new Date(Date.now() + 60_000), suspendedReason: "spam" }).where(eq(profiles.userId, id));
  expect(await page("/search?q=public_seeker", "suspended_reader")).toMatchObject({ reader: false, state: "results" });
});

async function indexMatches(query: string, rows: { id: number }[]) {
  const engine = createFakeEmbeddingEngine();
  const vector = (await engine.embed({ text: query, task: "query" })).vector;
  await h.db.insert(entryEmbeddings).values(rows.map(row => ({
    entryId: row.id, model: engine.model, embedding: vector, dim: EMBEDDING_DIM, sourceHash: "current",
  })));
}

it("fills the semantic section beside exactly twenty literal matches and keeps the Markdown cap", async () => {
  const query = "boundaryneedle";
  const rows = await h.db.insert(entries).values(Array.from({ length: 21 }, (_, i) => ({
    authorId, kind: "topic", lang: "en", title: i < 20 ? query : "Neighbor", body: "Body", sourceHash: "current",
  }))).returning();
  await indexMatches(query, rows);
  const result = await page(`/search?q=${query}`, "public_seeker");
  expect(result.next).toBeNull();
  expect(result.hits.map(hit => hit.matchKind)).toEqual([...Array(20).fill("literal"), "semantic"]);
  expect(result.hits.at(-1)?.id).toBe(rows[20].id);
  const html = await renderInRouter(() => routeElement(Search, { loaderData: result }), `/search?q=${query}`);
  expect(html).toContain(m.search_results_for({ q: query, count: 21 }));
  const md = await getMd(h, `/search.md?q=${query}`, { as: "public_seeker" });
  const items = parse(parseBlocks(await md.text())[0].body);
  expect(items).toHaveLength(20);
  for (const item of items) expect(item.match_kind).toBe("literal");
});

it("pages every literal exactly once and reserves a separate first-page allowance for nonliteral neighbors", async () => {
  vi.stubEnv("VILLAGES", "1");
  const [place] = await h.db.insert(villages).values({ slug: "pagination", name: "Pagination", kind: "open", description: "" }).returning();
  const query = "pagingneedle";
  const topic = { authorId, kind: "topic", lang: "ja", villageId: place.id, sourceHash: "current" };
  const literal = await h.db.insert(entries).values(Array.from({ length: 44 }, (_, i) => ({
    ...topic, title: i < 23 ? query : "Another heading", body: i < 43 ? query : "Original",
    createdAt: sql`'2026-01-01 00:00:00.000123+00'::timestamptz`,
  }))).returning();
  await h.db.insert(translations).values({ entryId: literal[43].id, field: "body", lang: "en", kind: "human", text: query });
  const other = await h.db.insert(entries).values(Array.from({ length: 21 }, () => ({ ...topic, body: "A semantic neighbor" }))).returning();
  await h.db.insert(entries).values({ ...topic, villageId: null, body: query });
  await indexMatches(query, [...literal, ...other]);
  const expected = [...literal.slice(0, 23).reverse(), ...literal.slice(23).reverse()].map(row => row.id);
  const embed = vi.spyOn(llm, "embed");
  for (const as of [undefined, "public_seeker"]) {
    embed.mockClear();
    let path = `/search?q=${query}&village=pagination&lang=en&rl=1`;
    const seen: number[] = [];
    for (const count of [20, 20, 4]) {
      const result = await page(path, as);
      const neighbors = as && !seen.length ? 20 : 0;
      expect(result.hits).toHaveLength(count + neighbors);
      seen.push(...result.hits.slice(0, count).map(hit => hit.id));
      const nearby = result.hits.slice(count);
      expect(nearby.every(hit => hit.matchKind === "semantic" && other.some(row => row.id === hit.id))).toBe(true);
      expect(new Set(nearby.map(hit => hit.id)).size).toBe(neighbors);
      const html = await renderInRouter(() => routeElement(Search, { loaderData: result }), path);
      expect(html).toContain(m.search_results_for_query({ q: query }));
      expect(html).toContain(`href="/search?lang=en&amp;rl=1&amp;q=${query}"`);
      expect(html).not.toContain("/search.md");
      expect(html).not.toContain(m.search_results_for({ q: query, count: result.hits.length }));
      const next = html.match(/<a(?=[^>]*rel="next")[^>]*href="([^"]+)"/)?.[1].replaceAll("&amp;", "&");
      if (seen.length === expected.length) expect(next).toBeUndefined();
      else {
        expect(next).toBeDefined();
        const nextPosition = html.indexOf('rel="next"');
        for (const hit of result.hits) {
          const position = html.indexOf(`href="${hit.href.replaceAll("&", "&amp;")}"`);
          expect(position).toBeGreaterThanOrEqual(0);
          if (hit.matchKind === "literal") expect(position).toBeLessThan(nextPosition);
          else expect(position).toBeGreaterThan(nextPosition);
        }
        path = next!;
        const params = new URL(path, "https://example.org").searchParams;
        expect(Object.fromEntries(params)).toMatchObject({ q: query, village: "pagination", lang: "en", rl: "1" });
      }
    }
    expect(seen).toEqual(expected);
    expect(embed).toHaveBeenCalledTimes(as ? 1 : 0);
  }
  expect(await h.outcome(() => load("/search?q=pagingneedle&after=invalid", "public_seeker"))).toMatchObject({ status: 400 });
  expect(embed).toHaveBeenCalledTimes(1);
});
