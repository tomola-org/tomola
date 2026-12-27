import { and, eq } from "drizzle-orm";
import { createElement } from "react";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TranslatedEntry } from "~/components/translated-entry";
import { entries, entryReferences, jobs, profiles, translations, villages, villageTranslations } from "~/lib/db/schema";
import { createTopic } from "~/lib/entries.server";
import { enabledLangs } from "~/lib/enabled-langs.server";
import { prepareUiLocale } from "~/lib/http/member-locale.server";
import { getRequestUiLocale, negotiateUiLocale, withLocaleHeaders } from "~/lib/http/locale.server";
import { prepareSearchUiLocale } from "~/lib/http/search-locale.server";
import { REPLIES_PER_PAGE } from "~/lib/pagination";
import { readingLangSearch } from "~/lib/reading-lang";
import { searchIndexingMiddleware } from "~/lib/search-indexing.server";
import { sitemapPages } from "~/lib/sitemap.server";
import { assertStartupConfig } from "~/lib/startup-checks.server";
import { topicIndexVersions, type IndexTranslation } from "~/lib/topic-indexing.server";
import { SAME_AS_SOURCE, villageSourceHash } from "~/lib/village-translations.server";
import * as home from "~/routes/home";
import * as principles from "~/routes/principles";
import * as sitemap from "~/routes/sitemap";
import * as topic from "~/routes/topic";
import * as topicTranslations from "~/routes/topic-translations";
import * as villagePage from "~/routes/village";
import { renderInRouter } from "./helpers/render-in-router";
import { routeMeta } from "./helpers/route-fixtures";
import { setupRouteHarness, type RouteHarness } from "./helpers/route-harness";
import { setTestLocale } from "./stubs/paraglide-runtime";

const origin = "https://forum.example.org";
const created = new Date("2025-03-01T00:00:00Z");
const edited = new Date("2025-03-02T00:00:00Z");
const translated = new Date("2025-03-03T00:00:00Z");

describe("search indexing configuration", () => {
  const env = { NODE_ENV: "test", TOMOLA_OPERATOR_DIR: process.env.TOMOLA_OPERATOR_DIR, SEARCH_INDEXING: "1", PUBLIC_READING: "1", BETTER_AUTH_URL: `${origin}/auth` };
  it("accepts an HTTPS public site and keeps the flag off by default", () => {
    expect(() => assertStartupConfig(env, () => {})).not.toThrow();
    expect(() => assertStartupConfig({ NODE_ENV: "test", TOMOLA_OPERATOR_DIR: process.env.TOMOLA_OPERATOR_DIR, SEARCH_INDEXING: "" }, () => {})).not.toThrow();
  });
  it.each([
    { PUBLIC_READING: "" }, { TOMOLA_SITE_STAGE: "test" }, { BETTER_AUTH_URL: "http://forum.example.org" },
    { BETTER_AUTH_URL: "" }, { SEARCH_INDEXING: "true" },
  ])("rejects incompatible startup configuration %o", override => {
    expect(() => assertStartupConfig({ ...env, ...override }, () => {})).toThrow(/SEARCH_INDEXING/);
  });
});

describe("topic edition eligibility", () => {
  const row = (field: string, overrides: Partial<IndexTranslation> = {}): IndexTranslation => ({
    lang: "en", field, kind: "primary", sourceHash: "current", flags: [], mentionRevision: 1, currentMentionRevision: 1,
    hasText: true, entryId: 1, updatedAt: translated, ...overrides,
  });
  const complete = [row("title"), row("body")];
  it.each([
    { case: "complete translation", rows: complete, expected: ["ja", "en"] },
    { case: "missing or pending", rows: [], expected: ["ja"] },
    { case: "missing title", rows: [row("body")], expected: ["ja"] },
    { case: "untitled", rows: [row("body")], untitled: true, expected: ["ja", "en"] },
    { case: "failed or stopped", rows: [row("title")], expected: ["ja"] },
    { case: "empty output", rows: [row("title"), row("body", { hasText: false })], expected: ["ja"] },
    { case: "source fallback", rows: [row("title"), row("body", { flags: ["untranslated"] })], expected: ["ja"] },
    { case: "closed language", rows: complete, closed: true, expected: ["ja"] },
    { case: "preview translation", rows: [row("title", { lang: "fr" }), row("body", { lang: "fr" })], expected: ["ja"] },
    { case: "preview original", rows: complete, source: "fr", expected: ["en", "fr"] },
    { case: "other with translation", rows: complete, source: "other", expected: ["en"] },
    { case: "other without translation", rows: [], source: "other", expected: [] },
    { case: "old primary", rows: [row("title"), row("body", { sourceHash: "old" })], expected: ["ja"] },
    { case: "stale human", rows: [row("title"), row("body", { kind: "human", flags: ["stale"] })], expected: ["ja"] },
    { case: "old mention revision", rows: [row("title"), row("body", { kind: "human", mentionRevision: 0 })], expected: ["ja"] },
    { case: "unversioned mentions", rows: [row("title"), row("body", { kind: "human", mentionRevision: null })], expected: ["ja", "en"] },
    { case: "old human without flag", rows: [row("title"), row("body", { kind: "human", sourceHash: "old" })], expected: ["ja"] },
    { case: "secondary only", rows: [row("title"), row("body", { kind: "secondary" })], expected: ["ja"] },
  ])("indexes the eligible editions for $case", ({ rows, expected, closed, untitled, source }) => {
    const versions = topicIndexVersions({ id: 1, lang: source ?? "ja", sourceHash: "current", hasTitle: !untitled, updatedAt: edited }, rows,
      closed ? ["ja", "fr"] : ["ja", "en", "fr"], ["fr"]);
    expect(versions.map(version => version.lang)).toEqual(expected);
  });
});

it.each([{ urls: 2, bytes: 10_000 }, { urls: 50_000, bytes: 250 }])("splits the sitemap at a count or UTF-8 size boundary %o", async limits => {
  const line = `<url><loc>${origin}/${"文".repeat(12)}</loc></url>\n`;
  async function* groups() {
    for (const id of [1, 2, 3, 4, 5]) yield { id, urls: [line] };
  }
  const pages = [];
  for await (const page of sitemapPages(groups(), 0, limits)) pages.push(page);
  expect(pages.length).toBeGreaterThan(1);
  expect(pages.reduce((count, page) => count + page.body.split("<loc>").length - 1, 0)).toBe(5);
  let count = 0;
  for (const page of pages) {
    expect(page.after).toBe(count);
    expect(Buffer.byteLength(page.body)).toBeLessThanOrEqual(limits.bytes);
    const urls = page.body.split("<loc>").length - 1;
    expect(urls).toBeLessThanOrEqual(limits.urls);
    count += urls;
  }
});

describe("public search pages", () => {
  let h: RouteHarness;
  let id: number;
  let hidden: number;
  let deleted: number;
  let closed: number;
  let other: number;
  let german: number;
  let italian: number;
  let fallback: number;
  let shortReply: number;
  let mixedReply: number;
  let mixedPreview: number;
  let preview: number;
  let translatedOther: number;
  const sourceBody = "公開の話題です。";
  const rootData = { publicReading: true, siteOrigin: origin, enabledLangs: ["ja", "en", "fr", "zh-Hans"] } as const;
  const villagePath = "/v/maple-reading";

  beforeAll(async () => {
    h = await setupRouteHarness();
    const author = await h.signIn("sitemap_writer", { readLangs: ["ja"] });
    await h.db.update(profiles).set({ displayLang: "en", uiLocale: "en" }).where(eq(profiles.userId, author));
    const create = async (lang: "ja" | "other" | "fr" | "de", title: string, langCode?: string) => {
      const result = await createTopic(h.db, author, { lang, title, body: sourceBody, langCode });
      if (!result.ok) throw new Error("Topic fixture failed");
      return result.id;
    };
    id = await create("ja", "公開の題");
    hidden = await create("de", "Withheld title");
    deleted = await create("de", "Deleted title");
    closed = await create("de", "Closed village title");
    other = await create("other", "Outside enabled languages");
    translatedOther = await create("other", "Translated outside enabled languages");
    german = await create("de", "Ein Text");
    italian = await create("other", "Un testo", "it");
    fallback = await create("ja", "短い題");
    shortReply = await create("ja", "読書");
    await h.db.insert(entries).values({
      kind: "reply", threadId: shortReply, authorId: author, lang: "ja", langSource: "default", body: "ありがとう",
    });
    await h.db.update(entries).set({ langSource: "default" }).where(eq(entries.id, fallback));
    preview = await create("fr", "Texte original");
    mixedPreview = await create("fr", "Discussion");
    await h.db.update(entries).set({ updatedAt: edited, createdAt: created }).where(eq(entries.id, id));
    await h.db.update(entries).set({ hiddenAt: edited }).where(eq(entries.id, hidden));
    await h.db.update(entries).set({ deletedAt: edited }).where(eq(entries.id, deleted));
    const [village] = await h.db.insert(villages).values({ kind: "closed", name: "Fixture village" }).returning({ id: villages.id });
    await h.db.update(entries).set({ villageId: village.id }).where(eq(entries.id, closed));
    for (const entryId of [id, fallback, translatedOther, german, italian, hidden, deleted, closed]) {
      const [source] = await h.db.select().from(entries).where(eq(entries.id, entryId));
      await h.db.insert(translations).values([
        { entryId, field: "title", lang: "en", kind: "primary", sourceHash: source.sourceHash, text: "Public title", createdAt: created, updatedAt: translated },
        { entryId, field: "body", lang: "en", kind: "primary", sourceHash: source.sourceHash, text: "Public translation.", createdAt: created, updatedAt: translated },
      ]);
    }
    const [source] = await h.db.select({ sourceHash: entries.sourceHash }).from(entries).where(eq(entries.id, id));
    await h.db.insert(translations).values([
      { entryId: id, field: "title", lang: "fr", kind: "primary", sourceHash: source.sourceHash, text: "Titre traduit" },
      { entryId: id, field: "body", lang: "fr", kind: "primary", sourceHash: source.sourceHash, text: "Texte traduit." },
      { entryId: id, field: "body", lang: "en", kind: "human", sourceHash: "old", flags: ["stale"], text: "Older English translation." },
    ]);
    // The third page consists of withheld slots. The fourth still has a public reply.
    const replies = Array.from({ length: 3 * REPLIES_PER_PAGE + 1 }, (_, i) => ({
      kind: "reply", threadId: id, authorId: author, lang: "ja", body: "Fixture reply",
      hiddenAt: i === 2 * REPLIES_PER_PAGE ? edited : null,
      deletedAt: i > REPLIES_PER_PAGE && i < 3 * REPLIES_PER_PAGE && i !== 2 * REPLIES_PER_PAGE ? edited : null,
    }));
    const inserted = await h.db.insert(entries).values(replies).returning({ id: entries.id });
    mixedReply = inserted[REPLIES_PER_PAGE].id;
    const replyHash = "b".repeat(64);
    await h.db.update(entries).set({ lang: "de", sourceHash: replyHash }).where(eq(entries.id, mixedReply));
    await h.db.insert(translations).values(["ja", "en"].map(lang => ({
      entryId: mixedReply, field: "body", lang, kind: "primary", sourceHash: replyHash, text: "Translated reply",
    })));
    const [reply] = await h.db.insert(entries).values({
      kind: "reply", threadId: mixedPreview, authorId: author, lang: "ja", body: "返信です。", sourceHash: replyHash,
    }).returning({ id: entries.id });
    await h.db.insert(translations).values({
      entryId: reply.id, field: "body", lang: "fr", kind: "primary", sourceHash: replyHash, text: "Réponse",
    });
    await h.db.update(entries).set({ replyCount: replies.filter(r => !r.deletedAt).length }).where(eq(entries.id, id));

    const [maple, empty, ended, river, language, unknown] = await h.db.insert(villages).values([
      { kind: "open", slug: "maple-reading", sourceLang: "ja", name: "かえでの読書会", description: "本を読みます。" },
      { kind: "open", slug: "quiet-reading", sourceLang: "ja", name: "静かな読書会" },
      { kind: "open", slug: "ended-reading", sourceLang: "ja", endedAt: edited, name: "終わった読書会" },
      { kind: "invite_public", slug: "river-reading", sourceLang: "fr", name: "Lecture au bord de l’eau" },
      { kind: "open", slug: "fr", language: "fr", sourceLang: "ja", system: true },
      { kind: "open", slug: "unnamed-language", name: "Source language unset" },
    ]).returning();
    const placeTopic = (villageId: string) => ({ kind: "topic", villageId, authorId: author, lang: "ja", title: "読む本", body: "本の紹介です。" });
    await h.db.insert(entries).values([
      ...Array.from({ length: 41 }, () => placeTopic(maple.id)),
      { ...placeTopic(empty.id), hiddenAt: edited }, { ...placeTopic(empty.id), deletedAt: edited },
      ...[ended, river, language, unknown].map(village => placeTopic(village.id)),
    ]);
    const current = { villageId: maple.id, sourceHash: villageSourceHash(maple), state: "ready" } as const;
    await h.db.insert(villageTranslations).values([
      { ...current, lang: "en", name: "Maple Reading", description: "We read books." },
      { ...current, lang: "fr", name: "Lecture sous l’érable", description: "Nous lisons des livres." },
      { ...current, lang: "de", sourceHash: "a".repeat(64), name: "Lesekreis", description: "Wir lesen Bücher." },
      { ...current, lang: "es", state: "failed", errorCode: SAME_AS_SOURCE },
      // A name that came back unchanged is stored as null and read in the original.
      { ...current, lang: "ko", name: null, description: "책을 읽습니다." },
    ]);
  });

  beforeEach(() => {
    vi.stubEnv("BETTER_AUTH_URL", origin);
    vi.stubEnv("PUBLIC_READING", "1");
    vi.stubEnv("SEARCH_INDEXING", "1");
    vi.stubEnv("TOMOLA_SITE_STAGE", "");
    vi.stubEnv("ENABLED_LANGS", "ja,en,fr,zh-Hans");
    vi.stubEnv("PREVIEW_LANGS", "fr,zh-Hans");
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(() => h?.restore());

  const request = (path: string, init?: RequestInit) => new Request(new URL(path, origin), init);
  const args = (request: Request) => ({ request, params: {}, url: new URL(request.url), pattern: "", context: new RouterContextProvider() });
  const topicArgs = (request: Request, id: number) => ({ ...args(request), params: { id: String(id) } });
  const noIndex = (tags: readonly object[], response: Response) => {
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex");
    expect(tags).toContainEqual({ name: "robots", content: "noindex" });
    expect(tags).not.toContainEqual(expect.objectContaining({ rel: "canonical" }));
    expect(tags.some(tag => "hrefLang" in tag)).toBe(false);
  };
  async function discussion(path: string, id: number, init?: RequestInit) {
    const routeArgs = topicArgs(request(path, init), id);
    await prepareUiLocale(routeArgs.request);
    await prepareSearchUiLocale(routeArgs.request);
    const ui = negotiateUiLocale(routeArgs.request, enabledLangs(), getRequestUiLocale(routeArgs.request)).locale;
    const result = await (async () => {
      setTestLocale(ui);
      const page = await topic.loader(routeArgs).finally(() => setTestLocale("en"));
      const tags = routeMeta(topic.meta, { loaderData: page, rootData, location: { pathname: `/t/${id}`, search: routeArgs.url.search } });
      return { page, tags };
    })();
    const response = await searchIndexingMiddleware(routeArgs, async () => withLocaleHeaders(new Response(null, {
      headers: { "Content-Type": "text/html", Vary: "Accept-Encoding", ...topic.headers() },
    }))) as Response;
    return { ...result, ui, response };
  }

  const villageArgs = (req: Request) => ({ ...args(req), params: { slug: new URL(req.url).pathname.split("/")[2].replace(/\.data$/, "") } });
  const loadSitemap = (path = "/sitemap.xml") => sitemap.loader(args(request(path)) as Parameters<typeof sitemap.loader>[0]);
  async function visitVillage(path: string, init?: RequestInit) {
    const routeArgs = villageArgs(request(path, init));
    await prepareUiLocale(routeArgs.request);
    await prepareSearchUiLocale(routeArgs.request);
    const ui = negotiateUiLocale(routeArgs.request, enabledLangs(), getRequestUiLocale(routeArgs.request)).locale;
    setTestLocale(ui);
    try {
      const page = await villagePage.loader(routeArgs);
      const { pathname, search } = routeArgs.url;
      const tags = routeMeta(villagePage.meta, { loaderData: page, rootData, location: { pathname, search } });
      const response = await searchIndexingMiddleware(routeArgs, async () => withLocaleHeaders(new Response(null, {
        headers: { "Content-Type": "text/html", ...villagePage.headers() },
      }))) as Response;
      return { page, tags, response, ui };
    } finally {
      setTestLocale("en");
    }
  }

  describe("village editions", () => {
    beforeEach(() => {
      vi.stubEnv("VILLAGES", "1");
      vi.stubEnv("ENABLED_LANGS", "ja,en,fr,zh-Hans,de,es,ko");
    });

    it("publishes the default list in its original and translated editions", async () => {
      for (const [suffix, lang, name, description] of [
        ["", "ja", "かえでの読書会", "本を読みます。"],
        ["?lang=ja", "ja", "かえでの読書会", "本を読みます。"],
        ["?lang=en", "en", "Maple Reading", "We read books."],
        ["?lang=ko", "ko", "かえでの読書会", "책을 읽습니다."],
      ]) {
        const path = suffix ? villagePath + suffix : "/v/MAPLE-READING";
        const { page, tags, response, ui } = await visitVillage(path);
        const canonical = `${origin}${villagePath}${suffix}`;
        expect(ui).toBe(lang);
        expect(page.village).toMatchObject({ name, description });
        expect(response.headers.get("X-Robots-Tag")).toBeNull();
        expect(tags).not.toContainEqual({ name: "robots", content: "noindex" });
        expect(tags).toContainEqual(expect.objectContaining({ rel: "canonical", href: canonical }));
        expect(tags).toContainEqual({ property: "og:url", content: canonical });
        expect(tags.filter(tag => "hrefLang" in tag)).toEqual([
          expect.objectContaining({ hrefLang: "ja", href: `${origin}${villagePath}?lang=ja` }),
          expect.objectContaining({ hrefLang: "en", href: `${origin}${villagePath}?lang=en` }),
          expect.objectContaining({ hrefLang: "ko", href: `${origin}${villagePath}?lang=ko` }),
          expect.objectContaining({ hrefLang: "x-default", href: `${origin}${villagePath}` }),
        ]);
      }
      expect((await visitVillage(`${villagePath}.data`)).ui).toBe("ja");
      const subpage = request(`${villagePath}/chat`);
      await prepareSearchUiLocale(subpage);
      expect(negotiateUiLocale(subpage, enabledLangs()).locale).toBe("en");
      const previewOriginal = await visitVillage("/v/river-reading?lang=fr");
      expect(previewOriginal.page.indexing?.canonical).toBe(`${origin}/v/river-reading?lang=fr`);
      const explicit = await visitVillage(`${villagePath}?lang=en`, { headers: { Cookie: "PARAGLIDE_LOCALE=ja" } });
      expect(explicit.ui).toBe("ja");
      expect(explicit.tags).toContainEqual({ property: "og:locale", content: "en_US" });
      expect(explicit.response.headers.get("X-Robots-Tag")).toBeNull();
    });

    it("rejects excluded villages, unavailable editions, alternate lists and other hosts", async () => {
      for (const path of ["/v/fr", "/v/ended-reading", "/v/quiet-reading", "/v/unnamed-language", ...[
        "lang=de", "lang=fr", "lang=es", "page=2", "order=activity", "asks=1", "long=1", "lang=en&vorig=1", "peek=1",
        "membersPage=1", "invitesPage=1", "resolveReport=1", "end=confirm", "sl=en", "rl=en",
      ].map(query => `${villagePath}?${query}`)]) {
        const { tags, response } = await visitVillage(path);
        noIndex(tags, response);
      }
      const negotiated = await visitVillage(villagePath, { headers: { "Accept-Language": "fr" } });
      expect(negotiated.page.village.name).toBe("Lecture sous l’érable");
      noIndex(negotiated.tags, negotiated.response);
      const alias = await visitVillage(villagePath, { headers: { Host: "alias.example.org" } });
      noIndex(alias.tags, alias.response);
    });

    it("adds village editions after the principles without dates or topic-page duplication", async () => {
      const xml = await (await loadSitemap()).text();
      const neutral = `<loc>${origin}${villagePath}</loc>`;
      expect(xml.indexOf(`<loc>${origin}/principles?lang=en</loc>`)).toBeLessThan(xml.indexOf(neutral));
      expect(xml.indexOf(neutral)).toBeLessThan(xml.indexOf(`<loc>${origin}/t/${id}</loc>`));
      const villageItems = Array.from(xml.matchAll(/<url><loc>[^<]+\/v\/[^<]+<\/loc>.*?<\/url>/g), match => match[0]);
      expect(villageItems.map(item => item.match(/<loc>(.*?)<\/loc>/)?.[1])).toEqual([
        `${origin}${villagePath}`, `${origin}${villagePath}?lang=ja`, `${origin}${villagePath}?lang=en`, `${origin}${villagePath}?lang=ko`,
        `${origin}/v/river-reading`, `${origin}/v/river-reading?lang=fr`,
      ]);
      for (const item of villageItems.slice(0, 4)) {
        expect(item).toContain(`hreflang="ja" href="${origin}${villagePath}?lang=ja"`);
        expect(item).toContain(`hreflang="en" href="${origin}${villagePath}?lang=en"`);
        expect(item).toContain(`hreflang="x-default" href="${origin}${villagePath}"`);
        expect(item).not.toContain("<lastmod>");
      }
      expect(await (await loadSitemap(`/sitemap.xml?after=${id}`)).text()).not.toContain("/v/");
      const continued = await (await loadSitemap("/sitemap.xml?after=0&afterVillage=maple-reading")).text();
      expect(continued).toContain(`<loc>${origin}/v/river-reading</loc>`);
      expect(continued).not.toContain(neutral);
      expect(continued).not.toContain("/principles");
      expect((await loadSitemap(`/sitemap.xml?after=${id}&afterVillage=maple-reading`)).status).toBe(404);
      vi.stubEnv("VILLAGES", "");
      expect(await (await loadSitemap()).text()).not.toContain("/v/");
    });

    it("normalizes explicit language spelling only with indexing enabled", async () => {
      const req = request("/v/MAPLE-READING?lang=EN&order=activity&lang=ja");
      expect(await h.outcome(() => villagePage.loader(villageArgs(req)))).toMatchObject({
        status: 301, location: `${villagePath}?lang=en&order=activity`,
      });
      vi.stubEnv("SEARCH_INDEXING", "");
      const { page, tags, response, ui } = await visitVillage(villagePath);
      expect(ui).toBe("en");
      expect(page.village.name).toBe("Maple Reading");
      noIndex(tags, response);
      expect((await h.outcome(() => villagePage.loader(villageArgs(request(req.url))))).status).toBe(200);
      expect((await loadSitemap()).status).toBe(404);
    });
  });

  it("serves an introduction directly without indexing it or publishing sitemap links", async () => {
    const intro = await createTopic(h.db, h.ids.sitemap_writer, { lang: "ja", title: "自己紹介", body: sourceBody }, { asIntroduction: true });
    if (!intro.ok) throw new Error(intro.error);
    const path = `/t/${intro.id}`;
    for (const suffix of ["", "?lang=ja"]) {
      const { page, tags, response } = await discussion(path + suffix, intro.id);
      expect(page.topic.id).toBe(intro.id);
      noIndex(tags, response);
    }
    const xml = await (await loadSitemap()).text();
    expect(xml).toContain(`${origin}/t/${id}`);
    expect(xml).not.toContain(origin + path);
  });

  it("keeps public topic pages out of search and returns no sitemap when disabled", async () => {
    vi.stubEnv("SEARCH_INDEXING", "");
    const { tags, response, ui } = await discussion(`/t/${id}?lang=en`, id);
    expect(ui).toBe("en");
    expect(tags).toContainEqual({ name: "robots", content: "noindex" });
    expect(tags).not.toContainEqual(expect.objectContaining({ rel: "canonical" }));
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex");
    for (const [entry, query] of [[german, "orig=all"], [id, "page=2&orig=all"], [id, "page=2"]] as const) {
      const result = await discussion(`/t/${entry}?${query}`, entry);
      noIndex(result.tags, result.response);
    }
    expect((await sitemap.loader(args(request("/sitemap.xml")) as Parameters<typeof sitemap.loader>[0])).status).toBe(404);
  });

  it("uses self canonicals, reciprocal alternates and the language actually shown", async () => {
    const path = `/t/${id}`;
    for (const [suffix, ui, content, canonical] of [
      ["", "ja", "ja", path],
      ["?lang=en&sl=ja&rl=fr&posted=5", "fr", "en", `${path}?lang=en`],
      ["?lang=ja", "ja", "ja", `${path}?lang=ja`],
    ]) {
      const result = await discussion(path + suffix, id);
      expect(result.ui).toBe(ui);
      expect(result.page.displayLang).toBe(content);
      expect(result.tags).toContainEqual({ tagName: "link", rel: "canonical", href: origin + canonical });
      expect(result.tags.filter(tag => "hrefLang" in tag)).toEqual([
        { tagName: "link", rel: "alternate", hrefLang: "ja", href: `${origin}${path}?lang=ja` },
        { tagName: "link", rel: "alternate", hrefLang: "en", href: `${origin}${path}?lang=en` },
        { tagName: "link", rel: "alternate", hrefLang: "x-default", href: origin + path },
      ]);
      expect(result.tags).toContainEqual({ property: "og:url", content: origin + canonical });
      expect(result.tags).toContainEqual({ property: "og:locale", content: content === "ja" ? "ja_JP" : "en_US" });
      expect(result.tags).toContainEqual({ property: "og:title", content: content === "ja" ? "公開の題" : "Public title" });
      expect(result.tags).toContainEqual({ property: "og:description", content: content === "ja" ? sourceBody : "Public translation." });
      expect(result.tags).not.toContainEqual({ name: "robots", content: "noindex" });
      expect(result.response.headers.get("X-Robots-Tag")).toBeNull();
      expect(result.response.headers.get("Cache-Control")).toBe("private");
      expect(result.response.headers.get("Vary")).toBe("Accept-Encoding, Accept-Language, Cookie");
    }
    const fromBrowser = await discussion(path, id, { headers: { "Accept-Language": "en" } });
    expect(fromBrowser.ui).toBe("en");
    expect(fromBrowser.tags).toContainEqual({ property: "og:locale", content: "en_US" });
    const explicit = await discussion(`${path}?lang=en`, id, { headers: { Cookie: "PARAGLIDE_LOCALE=ja", "Accept-Language": "fr" } });
    expect(explicit.ui).toBe("ja");
    expect(explicit.page.displayLang).toBe("en");
    const member = h.request(`${path}?lang=ja`, { as: "sitemap_writer" });
    const signedIn = await discussion(`${path}?lang=ja`, id, { headers: member.headers });
    expect(signedIn.ui).toBe("en");
    expect(signedIn.page.displayLang).toBe("ja");
    expect(signedIn.page.share).toBeNull();
  });

  it("preserves the share card hint without indexing its address", async () => {
    const path = `/t/${id}?sl=en`;
    const enabled = await discussion(path, id);
    noIndex(enabled.tags, enabled.response);
    vi.stubEnv("SEARCH_INDEXING", "");
    const disabled = await discussion(path, id);
    expect(enabled.tags.filter(tag => "property" in tag)).toEqual(disabled.tags.filter(tag => "property" in tag));
    expect(enabled.tags).toContainEqual({ property: "og:url", content: `${origin}${path}` });
    expect(enabled.tags).toContainEqual({ property: "og:locale", content: "en_US" });
  });

  it("keeps the document's default language when deriving reading choices", async () => {
    const path = `/t/${id}`;
    const { page } = await discussion(path, id);
    const { current, usual, ui } = page.readingLanguage;
    expect(current).toBe("ja");
    const next = readingLangSearch("", "en", usual, ui);
    const switched = await discussion(path + next, id);
    expect(switched.page.displayLang).toBe("en");
    expect(switched.tags).toContainEqual({ property: "og:title", content: "Public title" });
  });

  it("excludes preview and older translations shown at neutral topic URLs", async () => {
    const path = `/t/${id}`;
    for (const [suffix, language, shown] of [["", "fr", "translation"], [`?old=${id}`, "en", "older"]] as const) {
      const { page, response, tags } = await discussion(path + suffix, id, { headers: { "Accept-Language": language } });
      expect(page.topic).toMatchObject({ display: { shown, translation: { lang: language } } });
      noIndex(tags, response);
    }
  });

  it("keeps each public reply page together with its own editions in HTML and the sitemap", async () => {
    const xml = await (await loadSitemap()).text();
    for (const page of [2, 4]) {
      const path = `/t/${id}?page=${page}`;
      const hrefs = [`${origin}${path}&lang=ja`, `${origin}${path}&lang=en`, origin + path];
      for (const href of hrefs) {
        const result = await discussion(href, id);
        expect(result.page.page).toBe(page);
        expect(result.response.headers.get("X-Robots-Tag")).toBeNull();
        expect(result.tags).toContainEqual({ tagName: "link", rel: "canonical", href });
        expect(result.page.indexing?.alternates.map(a => a.href)).toEqual(hrefs);
        const item = xml.split("</url>").find(item => item.includes(`<loc>${href.replaceAll("&", "&amp;")}</loc>`));
        for (const link of hrefs) expect(item).toContain(`href="${link.replaceAll("&", "&amp;")}"`);
      }
    }
    const rest = await (await loadSitemap(`/sitemap.xml?after=${id}&afterPage=2`)).text();
    expect(rest).not.toContain(`/t/${id}?page=2`);
    expect(rest).toContain(`/t/${id}?page=4`);
    expect(xml).not.toContain(`/t/${id}?page=3`);
    expect(xml).not.toContain(`/t/${id}?page=5`);
    for (const value of ["0", "5", "-1", "2.5"]) {
      const args = topicArgs(request(`/t/${id}?page=${value}`), id);
      expect((await h.outcome(() => topic.loader(args))).status).toBe(404);
    }
  });

  it("excludes empty reply pages and variations of the default list", async () => {
    for (const query of ["page=3", "tag=agree", "order=activity", "peek=1", "review=2", "write=agree", "reply_to=c-1", "nushi_reply=2", "page=2&page=1",
      `orig=${id}`, `page=2&tr=${id}`, "page=2&old=1", "page=2&lang=fr", "page=3&orig=all",
      "orig=all", "page=2&orig=all&lang=en", "page=2&orig=all&orig=all", "page=2&orig=all&order=activity"]) {
      const result = await discussion(`/t/${id}?${query}`, id);
      noIndex(result.tags, result.response);
    }
  });

  it("indexes one original outside the interface languages and keeps normal reading choices", async () => {
    const xml = await (await loadSitemap()).text();
    for (const [entry, tag] of [[german, "de"], [italian, "it"]] as const) {
      const path = `/t/${entry}`;
      const canonical = `${origin}${path}?orig=all`;
      const alternates = [
        { lang: "en", href: `${origin}${path}?lang=en` },
        { lang: tag, href: canonical },
        { lang: "x-default", href: origin + path },
      ];
      expect(xml.split(`<loc>${canonical}</loc>`)).toHaveLength(2);
      for (const { href } of alternates) {
        const result = await discussion(href, entry);
        expect(result.ui).toBe("en");
        expect(result.page.displayLang).toBe("en");
        expect(result.page.topic).toMatchObject({ display: { shown: href === canonical ? "original" : "translation" } });
        if (entry === italian) expect(result.page.topic).toMatchObject({ display: { sourceTag: "it" } });
        expect(result.page.indexing).toEqual({ canonical: href, alternates });
        expect(result.response.headers.get("X-Robots-Tag")).toBeNull();
        const item = xml.split("</url>").find(item => item.includes(`<loc>${href}</loc>`));
        for (const link of alternates) expect(item).toContain(`hreflang="${link.lang}" href="${link.href}"`);
      }
      for (const query of [`lang=${tag}`, `orig=${entry}`, "orig=all&tag=agree", "orig=all&old=1"]) {
        const result = await discussion(`${path}?${query}`, entry);
        noIndex(result.tags, result.response);
      }
    }
  });

  it("keeps unknown source codes out of language alternates", async () => {
    const xml = await (await loadSitemap()).text();
    for (const entry of [other, translatedOther]) {
      const href = `${origin}/t/${entry}?orig=all`;
      const result = await discussion(href, entry);
      expect(result.page.topic).toMatchObject({ display: { shown: "original", sourceTag: "" } });
      expect(result.page.indexing).toEqual({ canonical: href, alternates: [] });
      expect(xml).toContain(`<loc>${href}</loc>`);
      expect(xml).not.toContain(`href="${href}"`);
    }
    expect(xml).not.toContain(`<loc>${origin}/t/${other}</loc>`);
    expect(xml).not.toContain('hreflang="other"');
    expect(xml).not.toContain('hreflang="und"');
  });

  it("keeps a topic's saved default language for its URLs but omits its uncertain language alternate", async () => {
    const xml = await (await loadSitemap()).text();
    const base = `${origin}/t/${fallback}`;
    for (const href of [base, base + "?lang=ja", base + "?lang=en"]) {
      const result = await discussion(href, fallback);
      expect(result.page.indexing?.canonical).toBe(href);
      expect(result.response.headers.get("X-Robots-Tag")).toBeNull();
      expect(result.tags).not.toContainEqual(expect.objectContaining({ hrefLang: "ja" }));
      expect(xml).toContain(`<loc>${href}</loc>`);
    }
    expect(xml).not.toContain(`href="${base}?lang=ja"`);
    expect(xml).toContain(`hreflang="en" href="${base}?lang=en"`);
    expect(xml).not.toContain(base + "?orig=all");
    const duplicate = await discussion(base + "?orig=all", fallback);
    noIndex(duplicate.tags, duplicate.response);
  });

  it("keeps a disabled default language available as an untagged original", async () => {
    vi.stubEnv("ENABLED_LANGS", "en,fr,zh-Hans");
    const base = `${origin}/t/${fallback}`;
    const result = await discussion(base + "?orig=all", fallback);
    expect(result.page.topic).toMatchObject({ lang: "ja", display: { shown: "original" } });
    expect(result.page.indexing).toEqual({ canonical: base + "?orig=all", alternates: [] });
    const xml = await (await loadSitemap()).text();
    expect(xml).toContain(`<loc>${base}?orig=all</loc>`);
    expect(xml).not.toContain(`href="${base}?orig=all"`);
    expect(xml).not.toContain(base + "?lang=ja");
  });

  it("keeps the saved language on the heading and body of a default-language topic and reply", async () => {
    const { page, ui } = await discussion(`/t/${fallback}`, fallback);
    expect(ui).toBe("ja");
    const article = page.topic;
    const reply = (await discussion(`/t/${shortReply}`, shortReply)).page.replies[0];
    if (article.placeholder !== null || reply.placeholder !== null) throw new Error("Expected visible posts");
    const html = await renderInRouter(() => createElement(TranslatedEntry, {
      id: article.id, kind: "topic", lang: article.lang, title: article.title, html: article.html, display: article.display, meta: null,
    }));
    expect(html).toMatch(/<h1\b[^>]*\blang="ja"/);
    const bodyLang = (markup: string, body: string) => markup.split(body)[0].match(/\blang="([^"]*)"[^>]*>$/)?.[1];
    expect(bodyLang(html, article.html)).toBe("ja");
    const response = await renderInRouter(() => createElement(TranslatedEntry, {
      id: reply.id, kind: "reply", lang: reply.lang, title: null, html: reply.html, display: reply.display, meta: null,
    }));
    expect(bodyLang(response, reply.html)).toBe("ja");
  });

  it("adds no originals edition for a same-language reply saved from the author's default", async () => {
    const base = `${origin}/t/${shortReply}`;
    const xml = await (await loadSitemap()).text();
    for (const href of [base, base + "?lang=ja"]) {
      expect((await discussion(href, shortReply)).page.indexing?.canonical).toBe(href);
      expect(xml).toContain(`<loc>${href}</loc>`);
    }
    expect(xml).not.toContain(base + "?orig=all");
    const duplicate = await discussion(base + "?orig=all", shortReply);
    noIndex(duplicate.tags, duplicate.response);
  });

  it("canonicalizes unrelated parameters on ordinary, translated and originals pages", async () => {
    for (const query of ["", "page=2&lang=en", "page=2&orig=all"]) {
      const path = `/t/${id}`;
      const href = origin + path + (query ? "?" + query : "");
      const result = await discussion(`${path}?utm_source=mail&fbclid=123&${query}`, id);
      expect(result.tags).toContainEqual({ tagName: "link", rel: "canonical", href });
      expect(result.response.headers.get("X-Robots-Tag")).toBeNull();
    }
  });

  it("uses the ordinary source edition once its language is enabled", async () => {
    vi.stubEnv("ENABLED_LANGS", "ja,en,fr,zh-Hans,de");
    const path = `/t/${german}`;
    const original = await discussion(`${path}?lang=de`, german);
    expect(original.page.indexing?.canonical).toBe(`${origin}${path}?lang=de`);
    const duplicate = await discussion(`${path}?orig=all`, german);
    noIndex(duplicate.tags, duplicate.response);
    const xml = await (await loadSitemap()).text();
    expect(xml).toContain(`<loc>${origin}${path}?lang=de</loc>`);
    expect(xml).not.toContain(`${path}?orig=all`);
  });

  it("exposes a reply in its own language even when both ordinary editions translate it", async () => {
    const path = `/t/${id}?page=2`;
    for (const lang of ["ja", "en"]) {
      const ordinary = await discussion(`${path}&lang=${lang}`, id);
      expect(ordinary.page.replies).toContainEqual(expect.objectContaining({
        id: mixedReply, display: expect.objectContaining({ shown: "translation" }),
      }));
    }
    const result = await discussion(`${path}&orig=all`, id, { headers: { "Accept-Language": "en" } });
    expect(result.page.indexing).toEqual({ canonical: `${origin}${path}&orig=all`, alternates: [] });
    expect(result.page.topic).toMatchObject({ lang: "ja", display: { shown: "original" } });
    expect(result.page.replies).toMatchObject([{ id: mixedReply, lang: "de", display: { shown: "original" } }]);
    const switched = await discussion(`${path}&orig=all&tr=${mixedReply}`, id);
    expect(switched.page.replies).toMatchObject([{ display: { shown: "translation" } }]);
    noIndex(switched.tags, switched.response);
    const xml = await (await loadSitemap()).text();
    expect(xml).toContain(`<loc>${origin}${path}&amp;orig=all</loc>`);
    expect(xml).not.toContain(`/t/${id}?orig=all`);
    expect(xml).not.toContain(`/t/${id}?page=4&amp;orig=all`);
  });

  it("keeps a preview translation of a reply out of the topic's source edition in search", async () => {
    const path = `/t/${mixedPreview}`;
    for (const suffix of ["", "?lang=fr"]) {
      const result = await discussion(path + suffix, mixedPreview);
      expect(result.page.replies).toMatchObject([{ display: { shown: "translation" } }]);
      noIndex(result.tags, result.response);
    }
    const result = await discussion(`${path}?orig=all`, mixedPreview);
    expect(result.page.replies).toMatchObject([{ display: { shown: "original" } }]);
    expect(result.page.indexing?.canonical).toBe(`${origin}${path}?orig=all`);
    const xml = await (await loadSitemap()).text();
    expect(xml).toContain(`<loc>${origin}${path}?orig=all</loc>`);
    expect(xml).not.toContain(`<loc>${origin}${path}</loc>`);
    expect(xml).not.toContain(`<loc>${origin}${path}?lang=fr</loc>`);
  });

  async function panelThread(stanceTag: string | null, onSecondPage: boolean, lang = "fr", asksStance = true) {
    const authorId = h.ids.sitemap_writer;
    const [question] = await h.db.insert(entries).values({
      kind: "topic", authorId, lang, title: "Question", body: "Discussion", asksStance,
    }).returning();
    const reply = { kind: "reply", authorId, threadId: question.id, lang, body: "Discussion" };
    const filler = Array.from({ length: REPLIES_PER_PAGE }, () => reply);
    const tagged = { ...reply, lang: "ja", body: "返信", stanceTag, sourceHash: "d".repeat(64) };
    const rows = await h.db.insert(entries).values(onSecondPage ? [...filler, tagged] : [tagged, ...filler])
      .returning({ id: entries.id });
    const entryId = rows[onSecondPage ? REPLIES_PER_PAGE : 0].id;
    const translation = { entryId, field: "body", lang, kind: "primary", sourceHash: tagged.sourceHash, text: "Reply" };
    return { id: question.id, translation };
  }

  it.each([
    { tag: "agree", onSecondPage: false },
    { tag: "objection", onSecondPage: true },
  ])("excludes both source pages for a translated $tag excerpt from another page", async ({ tag, onSecondPage }) => {
    const { id, translation } = await panelThread(tag, onSecondPage);
    await h.db.insert(translations).values(translation);
    const xml = await (await loadSitemap()).text();
    for (const second of [false, true]) {
      const base = `${origin}/t/${id}${second ? "?page=2" : ""}`;
      const prefix = base + (second ? "&" : "?");
      for (const path of [base, prefix + "lang=fr"]) {
        const { page, tags, response } = await discussion(path, id);
        if (second !== onSecondPage) {
          if (tag === "agree") expect(page.question.reasons?.agree[0].excerpt.lang).toBe("fr");
          else expect(page.question.objections?.objections[0].lang).toBe("fr");
        }
        noIndex(tags, response);
        expect(xml).not.toContain(`<loc>${path.replace("&", "&amp;")}</loc>`);
      }
      const originals = prefix + "orig=all";
      expect((await discussion(originals, id)).page.indexing?.canonical).toBe(originals);
      expect(xml).toContain(`<loc>${originals.replace("&", "&amp;")}</loc>`);
    }
  });

  it("keeps the originals URL when a newer objection by the same writer takes the panel slot", async () => {
    const { id, translation } = await panelThread("objection", true);
    await h.db.insert(translations).values(translation);
    const [newer] = await h.db.insert(entries).values({
      kind: "reply", authorId: h.ids.sitemap_writer, threadId: id, lang: "fr", body: "Objection", stanceTag: "objection",
    }).returning();
    const base = `${origin}/t/${id}`;
    const { page, tags, response } = await discussion(base, id);
    expect(page.question.objections?.objections.map(item => item.id)).toEqual([newer.id]);
    noIndex(tags, response);
    expect((await discussion(base + "?orig=all", id)).page.indexing?.canonical).toBe(base + "?orig=all");
    expect(await (await loadSitemap()).text()).toContain(`<loc>${base}?orig=all</loc>`);
  });

  it.each(["missing", "excluded", "other target", "hidden", "deleted", "excluded writer", "untagged", "non-question", "released language"])(
    "retains the ordinary first page when the later reply cannot contribute a preview excerpt (%s)", async scenario => {
      const lang = scenario === "released language" ? "en" : "fr";
      const { id, translation } = await panelThread(scenario === "untagged" ? null : "disagree", true, lang, scenario !== "non-question");
      if (scenario !== "missing") await h.db.insert(translations).values({
        ...translation, lang: scenario === "other target" ? "zh-Hans" : lang, flags: scenario === "excluded" ? ["untranslated"] : [],
      });
      if (scenario === "hidden" || scenario === "deleted") {
        await h.db.update(entries).set(scenario === "hidden" ? { hiddenAt: edited } : { deletedAt: edited })
          .where(eq(entries.id, translation.entryId));
      }
      const writer = eq(profiles.userId, h.ids.sitemap_writer);
      if (scenario === "excluded writer") await h.db.update(profiles).set({ reactionsExcludedAt: edited }).where(writer);
      try {
        const base = `${origin}/t/${id}`;
        const xml = await (await loadSitemap()).text();
        for (const path of [base, base + "?lang=" + lang]) {
          expect((await discussion(path, id)).page.indexing?.canonical).toBe(path);
          expect(xml).toContain(`<loc>${path}</loc>`);
        }
        expect(xml).not.toContain(`<loc>${base}?orig=all</loc>`);
      } finally {
        await h.db.update(profiles).set({ reactionsExcludedAt: null }).where(writer);
      }
    },
  );

  it("adds the originals edition only for replies translated in every eligible edition", async () => {
    const authorId = h.ids.sitemap_writer;
    const sourceHash = "a".repeat(64);
    const [question] = await h.db.insert(entries).values({
      kind: "topic", authorId, lang: "ja", body: "読書会", sourceHash,
    }).returning();
    const [reply] = await h.db.insert(entries).values({
      kind: "reply", authorId, threadId: question.id, lang: "en", langSource: "default", body: "Thank you!", sourceHash,
    }).returning();
    const base = `${origin}/t/${question.id}`;
    const check = async (needed: boolean) => {
      const result = await discussion(base + "?orig=all", question.id);
      const xml = await (await loadSitemap()).text();
      expect(xml.includes(`<loc>${base}?orig=all</loc>`)).toBe(needed);
      if (needed) expect(result.page.indexing?.canonical).toBe(base + "?orig=all");
      else noIndex(result.tags, result.response);
    };
    await check(false);
    await h.db.insert(translations).values({
      entryId: reply.id, field: "body", lang: "ja", kind: "primary", text: "ありがとう", sourceHash, flags: ["untranslated"],
    });
    await check(false);
    await h.db.update(translations).set({ flags: [] }).where(eq(translations.entryId, reply.id));
    await check(true);
    await h.db.insert(translations).values({
      entryId: question.id, field: "body", lang: "en", kind: "primary", text: "Reading group", sourceHash,
    });
    expect((await discussion(base + "?lang=en", question.id)).page.replies).toMatchObject([{ display: { shown: "original" } }]);
    await check(false);
  });

  it("shows original excerpts and linked titles throughout the originals edition", async () => {
    vi.stubEnv("VILLAGES", "1");
    const [village] = await h.db.insert(villages).values({ kind: "open", name: "Books", slug: "book-discussion", sourceLang: "en" }).returning();
    await h.db.insert(villageTranslations).values({
      villageId: village.id, lang: "fr", name: "Livres", state: "ready", sourceHash: villageSourceHash(village),
    });
    const post = { authorId: h.ids.sitemap_writer, lang: "ja", sourceHash: "c".repeat(64), body: "本文" };
    const question = { ...post, kind: "topic", asksStance: true, villageId: village.id };
    const [parent] = await h.db.insert(entries).values({ ...question, title: "元の問い" }).returning();
    const [current] = await h.db.insert(entries).values({ ...question, lang: "fr", title: "Pourquoi ?", altOf: parent.id }).returning();
    const [alternative, related] = await h.db.insert(entries).values([
      { ...question, title: "別の問い", altOf: current.id }, { ...question, title: "関連する話題" },
    ]).returning();
    const reply = { ...post, kind: "reply", threadId: current.id };
    const [reason, objection] = await h.db.insert(entries).values([
      { ...reply, body: "賛成の理由", stanceTag: "agree" }, { ...reply, body: "反対意見", stanceTag: "objection" },
    ]).returning();
    await h.db.insert(entryReferences).values({ sourceEntryId: current.id, targetEntryId: related.id });
    const french = { lang: "fr", kind: "primary", sourceHash: post.sourceHash };
    const base = `${origin}/t/${current.id}`;
    await h.db.insert(translations).values([parent, alternative, related].map(row =>
      ({ ...french, entryId: row.id, field: "title", text: "Titre " + row.id })));
    expect((await discussion(base, current.id)).page.indexing?.canonical).toBe(base);
    expect(await (await loadSitemap()).text()).toContain(`<loc>${base}</loc>`);
    await h.db.insert(translations).values([reason, objection].map(row =>
      ({ ...french, entryId: row.id, field: "body", text: "Réponse " + row.id })));
    for (const original of [false, true]) {
      const { page } = await discussion(original ? base + "?orig=all" : base, current.id);
      const lang = original ? "ja" : "fr";
      const title = (row: typeof parent) => ({ text: original ? row.title : "Titre " + row.id, lang });
      const excerpt = (row: typeof reason) => original ? row.body : "Réponse " + row.id;
      expect(page.question.reasons?.agree[0].excerpt).toMatchObject({ text: excerpt(reason), lang, pending: false });
      expect(page.question.objections?.objections[0]).toMatchObject({ excerpt: excerpt(objection), lang });
      expect(page.question.objections?.alternatives[0].title).toMatchObject(title(alternative));
      expect(page.question.origin?.title).toMatchObject(title(parent));
      expect(page.related.rows[0].title).toMatchObject(title(related));
      expect(page.village?.name).toBe(original ? village.name : "Livres");
      expect(page.continuation?.village.name).toBe(original ? village.name : "Livres");
      expect(page.continuation?.topics.find(item => item.id === related.id)?.title).toMatchObject(title(related));
      if (original) expect(page.indexing?.canonical).toBe(base + "?orig=all");
    }
  });

  it("keeps exclusions out of metadata and withholds restricted content", async () => {
    for (const [path, entry] of [[`/t/${id}?lang=de`, id], [`/t/${id}?lang=fr`, id], [`/t/${id}?lang=unknown`, id],
      [`/t/${hidden}`, hidden], [`/t/${hidden}?orig=all`, hidden], [`/t/${other}`, other]] as const) {
      const { tags, response, page } = await discussion(path, entry);
      expect(tags).toContainEqual({ name: "robots", content: "noindex" });
      expect(tags).not.toContainEqual(expect.objectContaining({ rel: "canonical" }));
      expect(tags).not.toContainEqual(expect.objectContaining({ hrefLang: "x-default" }));
      expect(response.headers.get("X-Robots-Tag")).toBe("noindex");
      if (entry === hidden) {
        expect(page.topic).toEqual({ id: hidden, placeholder: "hidden" });
        expect(JSON.stringify(page)).not.toContain("Withheld title");
        expect(JSON.stringify(page)).not.toContain(sourceBody);
      }
      if (entry === other) expect(page.displayLang).toBe("en");
    }
    for (const entry of [deleted, closed]) for (const suffix of ["", "?orig=all", "?page=2&orig=all"]) {
      const result = await h.outcome(() => topic.loader(topicArgs(request(`/t/${entry}${suffix}`), entry)));
      expect(result.status).toBe(404);
    }
    for (const init of [{ headers: { Host: "alias.example.org" } }, {}]) {
      const path = init.headers ? `/t/${id}` : `https://alias.example.org/t/${id}`;
      const { tags, response } = await discussion(path, id, init);
      expect(tags).not.toContainEqual(expect.objectContaining({ rel: "canonical" }));
      expect(response.headers.get("X-Robots-Tag")).toBe("noindex");
    }
    const outside = await discussion(`/t/${translatedOther}`, translatedOther);
    expect(outside.page.displayLang).toBe("en");
    expect(outside.page.indexing?.alternates.map(({ lang }) => lang)).toEqual(["en", "x-default"]);
  });

  it.each([
    ["lang=zh_hans&sl=en", "lang=zh-Hans&sl=en"], ["lang=EN&keep=1", "lang=en&keep=1"],
    ["lang=&keep=1", "keep=1"], ["lang=ja&keep=1&lang=en", "lang=ja&keep=1"],
    ["lang=unknown&lang=en&keep=1", "lang=unknown&keep=1"],
  ])("redirects spelling and repeated parameters (%s)", async (before, after) => {
    const path = `/t/${id}`;
    const result = await h.outcome(() => topic.loader(topicArgs(request(`${path}?${before}`), id)));
    expect(result).toMatchObject({ status: 301, location: `${path}?${after}` });
  });

  it("indexes only the first page of the home list", async () => {
    for (const [suffix, indexed] of [["?lang=en", true], ["?page=2", false]] as const) {
      const routeArgs = args(request(`/${suffix}`));
      const page = await home.loader(routeArgs as Parameters<typeof home.loader>[0]);
      expect(page.indexing?.canonical).toBe(indexed ? `${origin}/` : undefined);
      if (!indexed) {
        const tags = routeMeta(home.meta, { loaderData: page, rootData });
        const response = await searchIndexingMiddleware(routeArgs, async () => new Response(null, { headers: { "Content-Type": "text/html" } })) as Response;
        noIndex(tags, response);
      }
    }
  });

  it("leaves the principles cache policy to the server", () => {
    expect(principles.headers()).toEqual({ "X-Robots-Tag": "noindex" });
  });

  it("indexes only reviewed principles editions actually shown", async () => {
    for (const [suffix, language, shown, indexed] of [
      ["", "", "ja", true], ["", "en", "en", true], ["", "fr", "fr", false], ["?lang=en", "", "en", true], ["?lang=fr", "", "fr", false],
    ] as const) {
      const routeArgs = args(request(`/principles${suffix}`, language ? { headers: { "Accept-Language": language } } : {}));
      await prepareSearchUiLocale(routeArgs.request);
      setTestLocale(negotiateUiLocale(routeArgs.request, enabledLangs()).locale);
      const page = await principles.loader(routeArgs as Parameters<typeof principles.loader>[0]).finally(() => setTestLocale("en"));
      expect(page.shown).toBe(shown);
      expect(page.indexing?.canonical).toBe(indexed ? `${origin}/principles${suffix}` : undefined);
      if (indexed) expect(page.indexing?.alternates.map(({ lang }) => lang)).toEqual(["ja", "en", "x-default"]);
      else {
        const tags = routeMeta(principles.meta, { loaderData: page, rootData });
        const response = await searchIndexingMiddleware(routeArgs, async () => new Response(null, { headers: { "Content-Type": "text/html", ...principles.headers() } })) as Response;
        noIndex(tags, response);
      }
    }
  });

  it("lists only public eligible editions with version dates and alternates", async () => {
    const load = (path: string) => sitemap.loader(args(request(path)) as Parameters<typeof sitemap.loader>[0]);
    const result = await load("/sitemap.xml");
    expect(result.status).toBe(200);
    expect(result.headers.get("Cache-Control")).toBe("public, max-age=60");
    const xml = await result.text();
    expect(xml).toContain(`<loc>${origin}/</loc>`);
    expect(xml).toContain(`<loc>${origin}/principles?lang=en</loc>`);
    expect(xml).toContain(`<loc>${origin}/t/${id}?lang=ja</loc><lastmod>${edited.toISOString()}</lastmod>`);
    expect(xml).toContain(`<loc>${origin}/t/${id}?lang=en</loc><lastmod>${translated.toISOString()}</lastmod>`);
    expect(xml).toContain(`hreflang="x-default" href="${origin}/t/${id}"`);
    expect(xml).toContain(`<loc>${origin}/t/${preview}?lang=fr</loc>`);
    expect(xml).toContain(`<loc>${origin}/t/${translatedOther}?lang=en</loc>`);
    for (const excluded of [`/t/${id}?lang=fr`, `/t/${hidden}`, `/t/${closed}`, `/t/${deleted}`, "/principles?lang=fr"]) {
      expect(xml).not.toContain(`<loc>${origin}${excluded}</loc>`);
      expect(xml).not.toContain(`<loc>${origin}${excluded}?`);
    }
    expect((await load("https://alias.example.org/sitemap.xml")).status).toBe(404);
  });

  it("drops translations after a source edit or a visibility flag", async () => {
    const original = await discussion(`/t/${id}?lang=en`, id);
    expect(original.page.indexing).toBeDefined();
    const [source] = await h.db.select({ sourceHash: entries.sourceHash }).from(entries).where(eq(entries.id, id));
    const body = and(eq(translations.entryId, id), eq(translations.field, "body"));
    try {
      await h.db.update(entries).set({ sourceHash: "changed" }).where(eq(entries.id, id));
      expect((await discussion(`/t/${id}?lang=en`, id)).page.indexing).toBeUndefined();
      await h.db.update(entries).set(source).where(eq(entries.id, id));
      await h.db.update(translations).set({ flags: ["quality_mismatch"] }).where(body);
      expect((await discussion(`/t/${id}?lang=en`, id)).page.indexing).toBeUndefined();
      const map = await sitemap.loader(args(request("/sitemap.xml")) as Parameters<typeof sitemap.loader>[0]);
      expect(await map.text()).not.toContain(`<loc>${origin}/t/${id}?lang=en</loc>`);
    } finally {
      await h.db.update(entries).set(source).where(eq(entries.id, id));
      await h.db.update(translations).set({ flags: [] }).where(body);
    }
  });

  it("leaves missing translation work to interactive reading and rejects bot requests", async () => {
    const path = `/t/${id}?lang=fr`;
    const before = await h.db.select({ id: jobs.id }).from(jobs);
    const robot = "Googlebot/2.1 (+http://www.google.com/bot.html)";
    const browser = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/123.0.0.0 Safari/537.36";
    for (const init of [{ headers: { "User-Agent": robot } }, { method: "HEAD", headers: { "User-Agent": browser } }]) {
      const { page } = await discussion(path, id, init);
      if (page.topic.placeholder !== null) throw new Error("Missing test topic");
      expect(page.topic.display.needsCurrent).toBeUndefined();
    }
    await discussion(path, id, { headers: { "User-Agent": browser, Purpose: "prefetch" } });
    const post = request(`/t/${id}/translations?lang=fr`, { method: "POST", headers: {
      Origin: origin, Referer: origin + path, "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "empty", "Sec-Fetch-Mode": "cors",
      "Content-Type": "application/json", "User-Agent": "MistralAI-User/1.0",
    }, body: JSON.stringify({ intent: "request", ids: [id] }) });
    expect((await h.outcome(() => topicTranslations.action(topicArgs(post, id)))).status).toBe(403);
    expect(await h.db.select({ id: jobs.id }).from(jobs)).toHaveLength(before.length);
  });
});
