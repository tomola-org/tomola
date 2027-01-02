import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createStaticHandler, RouterContextProvider } from "react-router";
import { entries, profiles, translations, villageMembers, villages } from "~/lib/db/schema";
import { createTopic } from "~/lib/entries.server";
import * as feeds from "~/lib/feeds.server";
import * as plainText from "~/lib/plain-text.server";
import { hitIpLimit, PUBLIC_READ_MINUTE_LIMIT } from "~/lib/rate-limit.server";
import { serveVillageMd, villageMdMiddleware } from "~/lib/md/twin.server";
import { loader as feedLoader } from "~/routes/feed";
import { parseBlocks } from "./helpers/md";
import { villageEmbedCode } from "~/lib/village-embed";
import * as embed from "~/routes/village-embed";
import Village, { loader as villageLoader } from "~/routes/village";
import { BASE, setupRouteHarness, type RouteHarness } from "./helpers/route-harness";
import { renderInRouter } from "./helpers/render-in-router";
import { routeElement } from "./helpers/route-fixtures";

vi.mock("~/paraglide/messages.js", async () => ({ m: (await import("./helpers/messages-json")).jsonMessages() }));

const CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors *";
const slug = "garden-embed";
const unsafeName = "Garden <script> & \"'\"";
const unsafeAuthor = "Writer <img> & \"'";
const unsafeTitle = "Title <script> & \"'";
let h: RouteHarness;
let translatedId: number;
let remarkId: number;
let handler: ReturnType<typeof createStaticHandler>;

beforeAll(async () => {
  vi.stubEnv("BETTER_AUTH_URL", BASE);
  vi.stubEnv("VILLAGES", "");
  vi.stubEnv("ENABLED_LANGS", "ja,en");
  h = await setupRouteHarness();
  const owner = await h.signIn("embed_owner", { homeArea: "en", readLangs: ["en"] });
  const reader = await h.signIn("embed_reader", { homeArea: "en", readLangs: ["en"] });
  await h.db.update(profiles).set({ displayName: unsafeAuthor }).where(eq(profiles.userId, owner));
  const [open] = await h.db.insert(villages).values({ slug, kind: "open", name: unsafeName }).returning();
  await h.db.insert(villageMembers).values([{ villageId: open.id, userId: owner, role: "owner" }, { villageId: open.id, userId: reader }]);
  const [restricted] = await h.db.insert(villages).values({ slug: "embed-closed", kind: "closed", name: "Secret village" }).returning();
  await h.db.insert(villageMembers).values({ villageId: restricted.id, userId: owner, role: "owner" });
  const [ended] = await h.db.insert(villages).values([
    { slug: "embed-ended", kind: "open", name: "Ended village", endedAt: new Date() },
    { slug: "embed-invite", kind: "invite_public", name: "Invitation village" },
    { slug: "en", kind: "open", language: "en", system: true },
  ]).returning();
  await h.db.insert(villageMembers).values({ villageId: ended.id, userId: owner, role: "owner" });
  const post = async (title: string | undefined, body: string, index: number, place = open.id) => {
    const made = await createTopic(h.db, owner, { lang: "en", title, body }, { now: new Date(Date.UTC(2025, 0, index + 1)) });
    if (!made.ok) throw new Error(made.error);
    await h.db.update(entries).set({ villageId: place }).where(eq(entries.id, made.id));
    return made.id;
  };
  for (let i = 0; i < 30; i++) await post(`Article ${i}`, "Body that must not appear in the list.", i);
  translatedId = await post(unsafeTitle, "Full article body.", 30);
  remarkId = await post(undefined, "A literal \\<form\\> & \"' remark", 31);
  const hidden = await post("Hidden title", "Hidden body", 32);
  const deleted = await post("Deleted title", "Deleted body", 33);
  await h.db.update(entries).set({ hiddenAt: new Date() }).where(eq(entries.id, hidden));
  await h.db.update(entries).set({ deletedAt: new Date() }).where(eq(entries.id, deleted));
  await post("Private title", "Private body", 34, restricted.id);
  const [source] = await h.db.select().from(entries).where(eq(entries.id, translatedId));
  await h.db.insert(translations).values({ entryId: translatedId, field: "title", lang: "ja", kind: "primary", engine: "fake", sourceHash: source.sourceHash, mentionRevision: source.mentionRevision, text: "訳された題" });
  const { middleware } = await import("~/root");
  handler = createStaticHandler([{ id: "root", path: "/", middleware, children: [
    { id: "embed", path: "v/:slug/embed", loader: args => embed.loader(args as never), middleware: embed.middleware },
  ] }]);
}, 120000);

beforeEach(() => {
  vi.stubEnv("PUBLIC_READING", "1");
  vi.stubEnv("VILLAGES", "1");
});
afterAll(() => { h.restore(); vi.unstubAllEnvs(); });

async function requestEmbed(village = slug, query = "", init?: RequestInit) {
  const request = new Request(`${BASE}/v/${village}/embed${query}`, init);
  return handler.queryRoute(request, {
    routeId: "embed",
    requestContext: new RouterContextProvider(),
    generateMiddlewareResponse: async queryRoute => await queryRoute(request) as Response,
  }) as Promise<Response>;
}

const snapshot = async (response: Response) => ({ status: response.status, headers: [...response.headers], body: await response.text() });
const topicLinks = (body: string) => [...body.matchAll(/href="[^"]+\/t\/([0-9]+)\?lang=/g)].map(match => Number(match[1]));

describe("public village embeds", () => {
  it("renders the newest visible topics with escaped text, explicit links and script-free HTML", async () => {
    const summarize = vi.spyOn(plainText, "markdownToPlainText");
    const response = await requestEmbed().finally(() => {
      const calls = summarize.mock.calls.length;
      summarize.mockRestore();
      expect(calls).toBe(0);
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("referrer-policy")).toBe("same-origin");
    const text = await response.text();
    const comment = text.match(/^<!doctype html>\s*<!--([\s\S]*?)-->/)?.[1];
    expect(comment).toContain(`${BASE}/help/village-blog.md`);
    expect(comment).not.toContain("Garden");
    expect(text).toContain("Garden &lt;script&gt; &amp; &quot;&#39;&quot;");
    expect(text).toContain("Title &lt;script&gt; &amp; &quot;&#39;");
    expect(text).toContain("Writer &lt;img&gt; &amp; &quot;&#39;");
    expect(text).toContain("A literal &lt;form&gt; &amp; &quot;&#39; remark");
    expect(text).not.toMatch(/<(script|form|img)\b/i);
    for (const secret of ["Hidden title", "Deleted title", "Private title", "Full article body", "Body that must not appear"]) expect(text).not.toContain(secret);
    expect(topicLinks(text)).toHaveLength(10);
    expect(topicLinks(text).slice(0, 2)).toEqual([remarkId, translatedId]);
    expect(text).toContain(`href="${BASE}/v/${slug}?lang=en"`);
    expect(text).toContain('<time datetime="2025-01-');
    for (const [link] of text.matchAll(/<a\b[^>]*>/g)) expect(link).toContain('target="_blank" rel="noopener"');
  });

  it("links feeds and embeds from Markdown and text twins of active public villages", async () => {
    const readTwin = (name: string, ext: string) => villageMdMiddleware({
      request: h.request(`/v/${name}.${ext}`), params: { slug: `${name}.${ext}` },
    }, async () => { throw new Error("Expected a Markdown response"); });
    for (const name of [slug, "embed-invite", "en"]) {
      const md = await readTwin(name, "md");
      const txt = await readTwin(name, "txt");
      expect(md.status).toBe(200);
      expect(txt.status).toBe(200);
      const markdown = await md.text();
      expect(await txt.text()).toBe(markdown);
      expect(parseBlocks(markdown)[0].fm).toMatchObject({
        feed: `${BASE}/v/${name}/feed.xml`,
        embed: `${BASE}/v/${name}/embed`,
      });
      expect((await feedLoader(h.args(h.request(`/v/${name}/feed.xml`), { slug: name }))).status).toBe(200);
      expect((await requestEmbed(name)).status).toBe(200);
    }
  });

  it("omits unavailable public resource links from readable twins and keeps restricted villages inaccessible", async () => {
    const read = (name: string) => villageMdMiddleware({
      request: h.request(`/v/${name}.md`, { as: "embed_owner" }), params: { slug: `${name}.md` },
    }, async () => { throw new Error("Expected a Markdown response"); });
    const expectNoLinks = async (name: string) => {
      const response = await read(name);
      expect(response.status).toBe(200);
      const { fm } = parseBlocks(await response.text())[0];
      expect(fm).not.toHaveProperty("feed");
      expect(fm).not.toHaveProperty("embed");
    };
    await expectNoLinks("embed-ended");
    expect((await read("embed-closed")).status).toBe(404);
    vi.stubEnv("PUBLIC_READING", "");
    await expectNoLinks(slug);
    expect((await read("embed-closed")).status).toBe(404);
    vi.stubEnv("VILLAGES", "");
    await expect(serveVillageMd(h.request(`/v/${slug}.md`, { as: "embed_owner" }), slug)).rejects.toMatchObject({ init: { status: 404 } });
  });

  it("negotiates the language without cookies and keeps it in every link", async () => {
    const explicit = await requestEmbed(slug, "?lang=ja", { headers: { "Accept-Language": "en" } });
    const japanese = await explicit.text();
    expect(japanese).toContain('<html lang="ja"');
    expect(japanese).toContain("訳された題");
    expect(japanese).toContain("Article 29");
    expect(japanese).toContain(`/t/${translatedId}?lang=ja`);
    expect(japanese).toContain(`/v/${slug}?lang=ja`);
    expect(await (await requestEmbed(slug, "", { headers: { "Accept-Language": "fr, ja-JP;q=0.9,en;q=0.8" } })).text()).toBe(japanese);
    expect(await (await requestEmbed(slug, "", { headers: { "Accept-Language": "xx" } })).text()).toContain('<html lang="en"');
  });

  it("accepts the lower and upper item counts and rejects invalid counts and languages before looking up the village", async () => {
    expect(topicLinks(await (await requestEmbed(slug, "?limit=1")).text())).toEqual([remarkId]);
    expect(topicLinks(await (await requestEmbed(slug, "?limit=30")).text())).toHaveLength(30);
    for (const query of ["?limit=0", "?limit=31", "?limit=1.5", "?limit=1e1", "?limit=", "?lang=fr", "?lang=zz"]) {
      const present = await snapshot(await requestEmbed(slug, query));
      expect(present.status, query).toBe(400);
      for (const name of ["embed-closed", "embed-ended", "missing"]) expect(await snapshot(await requestEmbed(name, query))).toEqual(present);
    }
  });

  it("responds identically for missing, closed, ended and disabled villages", async () => {
    const missing = await snapshot(await requestEmbed("missing"));
    expect(missing.status).toBe(404);
    expect(missing.body).not.toContain("Secret village");
    for (const name of ["embed-ended", "embed-closed"]) expect(await snapshot(await requestEmbed(name))).toEqual(missing);
    vi.stubEnv("PUBLIC_READING", "");
    expect(await snapshot(await requestEmbed())).toEqual(missing);
    vi.stubEnv("PUBLIC_READING", "1");
    vi.stubEnv("VILLAGES", "");
    expect(await snapshot(await requestEmbed())).toEqual(missing);
  });

  it("has the exact framing policy, no cookies, and no cache for public content or errors", async () => {
    const rateLimited = await (async () => {
      vi.stubEnv("TRUSTED_PROXY_HOPS", "1");
      vi.setSystemTime(Date.now());
      try {
        const ip = "192.0.2.15";
        const headers = new Headers({ "X-Forwarded-For": ip });
        for (let i = 0; i < PUBLIC_READ_MINUTE_LIMIT.limit; i++) await hitIpLimit(h.db, headers, "public-read");
        const response = await requestEmbed(slug, "", { headers: { "X-Forwarded-For": ip, Cookie: "better-auth.session_token=ignored" } });
        expect(response.headers.get("retry-after")).toBeTruthy();
        expect(response.headers.get("x-ratelimit-limit")).toBe(String(PUBLIC_READ_MINUTE_LIMIT.limit));
        expect((await requestEmbed(slug, "", { headers: { "X-Forwarded-For": "192.0.2.16" } })).status).toBe(200);
        return response;
      } finally { vi.useRealTimers(); vi.stubEnv("TRUSTED_PROXY_HOPS", "0"); }
    })();
    const load = vi.spyOn(feeds, "loadFeedItems").mockRejectedValueOnce(new Error("Fixture failure"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const failed = await requestEmbed().finally(() => { load.mockRestore(); log.mockRestore(); });
    const responses = [
      [200, await requestEmbed()],
      [404, await requestEmbed("missing")],
      [400, await requestEmbed(slug, "?lang=zz")],
      [405, await requestEmbed(slug, "", { method: "POST" })],
      [429, rateLimited],
      [500, failed],
    ] as const;
    for (const [status, response] of responses) {
      expect(response.status).toBe(status);
      expect(response.headers.get("content-security-policy")).toBe(CSP);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("x-robots-tag")).toBe("noindex");
      expect(response.headers.get("vary")).toBe("Accept-Language");
      expect(response.headers.has("set-cookie")).toBe(false);
      expect(response.headers.has("x-frame-options")).toBe(false);
    }
    const head = await snapshot(await requestEmbed(slug, "", { method: "HEAD" }));
    const get = await snapshot(await requestEmbed());
    expect(head).toEqual({ ...get, body: "" });
    const signed = h.request(`/v/${slug}/embed`, { as: "embed_owner" });
    const headers = new Headers(signed.headers);
    headers.set("Cookie", (headers.get("Cookie") ?? "") + "; PARAGLIDE_LOCALE=ja");
    headers.set("Authorization", "Bearer ignored");
    const readHeaders = vi.spyOn(Headers.prototype, "get");
    try {
      expect(await snapshot(await requestEmbed(slug, "?k=ignored", { headers }))).toEqual(get);
      expect(readHeaders.mock.calls.some(([name]) => name.toLowerCase() === "cookie")).toBe(false);
    } finally { readHeaders.mockRestore(); }
  });

  it("works on invitation-only public and language villages, with an empty message and explicit dark background", async () => {
    const invited = await requestEmbed("embed-invite", "?theme=dark");
    expect(invited.status).toBe(200);
    const html = await invited.text();
    expect(html).toContain("No posts yet.");
    expect(html).toContain("background:#191919");
    expect((await requestEmbed("en")).status).toBe(200);
    expect(await (await requestEmbed("en")).text()).toContain("background:#ffffff");
    const language = await villageLoader(h.args(h.request("/v/en?manage=1", { as: "embed_owner" }), { slug: "en" }));
    expect(language.embedCode).toBeUndefined();
  });

  it("generates escaped iframe attributes and shows the code only to the owner", async () => {
    const code = villageEmbedCode(`${BASE}/v/garden/embed?a=1&b=2`, unsafeName);
    expect(code).toBe(`<iframe src="${BASE}/v/garden/embed?a=1&amp;b=2" title="Garden &lt;script&gt; &amp; &quot;&#39;&quot;" loading="lazy" style="width:100%;height:480px;border:0"></iframe>`);
    for (const as of ["embed_owner", "embed_reader", undefined]) {
      const data = await villageLoader(h.args(h.request(`/v/${slug}?manage=1`, { as }), { slug }));
      const html = await renderInRouter(() => routeElement(Village, { loaderData: data }), `/v/${slug}?manage=1`);
      if (as === "embed_owner") {
        expect(data.embedCode).toContain(`${BASE}/v/${slug}/embed`);
        expect(html).toContain('aria-label="Embed on your site"');
        expect(html).toContain("readOnly");
      } else {
        expect(data.embedCode).toBeUndefined();
        expect(html).not.toContain("Embed on your site");
      }
    }
    expect((await villageLoader(h.args(h.request("/v/embed-ended?manage=1", { as: "embed_owner" }), { slug: "embed-ended" }))).embedCode).toBeUndefined();
  });
});
