import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ListMeta } from "~/components/list-meta";
import { TopicList } from "~/components/topic-list";
import type { TopicItem } from "~/lib/topic-list.server";
import Topic from "~/routes/topic";
import { topicData, topicEntry } from "./helpers/loader-fixtures";
import { renderInRouter } from "./helpers/render-in-router";
import { routeElement } from "./helpers/route-fixtures";
import { jsonMessages } from "./helpers/messages-json";
import { setTestMessages } from "./stubs/paraglide-messages";

beforeEach(() => setTestMessages(jsonMessages()));
afterEach(() => setTestMessages());

it("omits absent items and keeps word boundaries for reading and copying", () => {
  const html = renderToStaticMarkup(createElement(ListMeta, { items: [
    { key: "language", content: "Japanese" }, false,
    { key: "time", content: createElement("time", null, "2 hours ago") }, null,
    { key: "translation", content: "AI translation", badge: true }, undefined,
  ] }));
  expect(html.replace(/<[^>]+>/g, "")).toBe("Japanese 2 hours ago AI translation");
  expect((html.match(/class="sr-only"> <\/span>/g) ?? []).length).toBe(2);
  expect(renderToStaticMarkup(createElement(ListMeta, { items: [] })).replace(/<[^>]+>/g, "")).toBe("");
});

const base: TopicItem = {
  id: 1, lang: "ja", displayLang: "en", authorHandle: "writer", replyCount: 0,
  createdAt: "2026-10-01T12:34:00Z", lastActivityAt: "2026-10-02T12:34:00Z", latestReply: null,
  hidden: false, asksStance: false, insightful: { total: 0, langs: 0 },
  title: { text: "Title", readingMinutes: 2, lang: "en", kind: null, engine: null, fallback: false, stale: false, pending: false, fromBody: false },
};

it("renders a question without a stance form when the reader has no profile", async () => {
  const topics = [{ ...base, asksStance: true, stance: undefined }];
  const html = await renderInRouter(() => createElement(TopicList, { topics, langParam: null, empty: "none" }));
  expect(html).toContain('href="/t/1"');
  expect(html).not.toContain('action="/stance"');
  expect(html).not.toContain('name="stanceToken"');
});

it.each([2, 3])("shows the same main text estimate on the article and in the list (%i minutes)", async minutes => {
  const html = `<p>${"文".repeat(minutes * 500)}</p><section data-footnotes>${"注".repeat(9000)}</section>`;
  const topic = topicEntry({ html });
  const page = await renderInRouter(() => routeElement(Topic, { loaderData: topicData({ topic }) }), "/t/1");
  const topics = [{ ...base, title: { ...base.title, readingMinutes: topic.reading.original.minutes } }];
  const list = await renderInRouter(() => createElement(TopicList, { topics, langParam: null, empty: "none" }));
  const shown = minutes >= 3 ? jsonMessages().reading_minutes({ minutes }) : undefined;
  expect(page.match(/data-reading-time="">([^<]*)</)?.[1]).toBe(shown);
  expect(list.includes('data-meta-item="reading-time"')).toBe(shown !== undefined);
  if (shown) expect(list).toContain(shown);
});

it("shows an uploaded village image inside the village link, alongside its name", async () => {
  const iconUrl = `/media/${"a".repeat(64)}-256x256.webp`;
  const village = { slug: "sample", name: "Sample village" };
  const topics = [
    { ...base, village: { ...village, iconUrl } },
    { ...base, id: 2, village },
  ];
  const html = await renderInRouter(() => createElement(TopicList, { topics, langParam: null, empty: "none" }));
  const links = [...html.matchAll(/<a [^>]*href="\/v\/sample"[^>]*>(.*?)<\/a>/g)];
  expect(links).toHaveLength(2);
  expect(links[0][1]).toMatch(/<img\b[^>]*>/);
  expect(links[0][1]).toContain(`src="${iconUrl}"`);
  expect(links[0][1]).toContain('alt=""');
  expect(links[0][1].replace(/<[^>]*>/g, "")).toBe(village.name);
  expect(links[1][1]).toBe(village.name);
});

for (const rich of [false, true]) for (const badges of [false, true]) {
  it(`separates visible topic items structurally (optional items ${rich}, badges ${badges})`, async () => {
    const topic: TopicItem = {
      ...base, asksStance: badges, hidden: badges,
      ...(rich ? {
        authorName: "Example Writer", replyCount: 2, latestReply: { id: 4, page: 2 }, newReplies: { count: 1, href: "/t/1#c-4" },
        village: { slug: "sample", name: "Sample village" }, insightful: { total: 3, langs: 2 }, nushiCountLabel: "1 AI reply",
        title: { ...base.title, readingMinutes: 3, kind: "primary" as const, engine: "fake", pending: true, unavailable: true },
      } : {}),
    };
    const html = await renderInRouter(() => createElement(TopicList, { topics: [topic], compactMeta: true, langParam: null, empty: "none" }));
    const row = html.split('<li id="q-1"')[1].split("</li>")[0];
    const items = [...row.matchAll(/data-meta-item="([^"]+)"[^>]*>(<span class="sr-only"> <\/span>)?/g)];
    expect(items.map(([, name]) => name)).toEqual([
      ...(badges ? ["question", "hidden"] : []), "author", "date",
      ...(rich ? ["reading-time", "village", "translation", "pending", "unavailable", "replies", "new-replies", "nushi", "insightful"] : ["language"]),
    ]);
    for (const [, name, separator] of items) {
      if (name !== "question" && name !== "hidden") expect(separator).toBeDefined();
    }
    const messages = jsonMessages();
    const heading = badges ? `Title ${messages.question_badge()} ${messages.entry_hidden_mark_short()}` : "Title";
    const text = row.slice(row.indexOf(">") + 1).replace(/<[^>]+>/g, "");
    const author = topic.authorName ?? "@writer";
    expect(text.startsWith(`${heading} ${author} `)).toBe(true);
    const authorTitle = rich ? "Example Writer (@writer)" : "@writer";
    expect(row.match(/<span [^>]*data-meta-item="author"[^>]*>/)?.[0]).toContain(`title="${authorTitle}"`);
    expect(row.match(/<a [^>]*href="\/u\/writer"[^>]*>/)?.[0]).toContain(`title="${authorTitle}"`);
    expect(row.match(/<a [^>]*class="topic-title link-ui"[^>]*>Title<\/a>/)).not.toBeNull();
    expect(html).toContain(`dateTime="${base.lastActivityAt}"`);
    if (rich) {
      expect(row).toContain("Sample village");
      expect(row).toContain("3");
    }
  });
}
