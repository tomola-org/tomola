import { afterAll, beforeAll, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AuthorLink } from "~/components/author-link";
import { ChatMessageView } from "~/components/chat-message";
import { DisplayNameEvidence } from "~/components/display-name-evidence";
import { DisplayNameFields } from "~/components/display-name-fields";
import { m } from "~/paraglide/messages.js";
import { jsonMessages } from "./helpers/messages-json";
import { renderInRouter } from "./helpers/render-in-router";
import { setTestMessages } from "./stubs/paraglide-messages";

beforeAll(() => setTestMessages(jsonMessages()));
afterAll(() => setTestMessages());

it("isolates a supplementary Latin name in bylines and suppresses it in list labels", () => {
  const props = { handle: "writer", name: "山田太郎", latin: "Taro Yamada", reader: true };
  const html = renderToStaticMarkup(createElement(AuthorLink, { ...props, byline: true }));
  expect(html).toMatch(/<bdi dir="ltr"[^>]*>Taro Yamada<\/bdi>/);
  expect(html.indexOf("山田太郎")).toBeLessThan(html.indexOf("Taro Yamada"));
  expect(html.indexOf("Taro Yamada")).toBeLessThan(html.indexOf("@writer"));
  expect(renderToStaticMarkup(createElement(AuthorLink, props))).not.toContain("Taro Yamada");
});

it("renders stored fallback names in one field and exposes both differing names", () => {
  const render = (homeArea: "en" | "ja" | "other", displayName: string | null, displayNameLatin: string | null) => renderToStaticMarkup(createElement(DisplayNameFields, { homeArea, initial: { displayName, displayNameLatin } }));
  const single = render("en", null, "Taylor Writer");
  expect(single).toMatch(/name="displayName"[^>]*value="Taylor Writer"/);
  const additional = single.match(/<details\b[^>]*>([\s\S]*?)<\/details>/)?.[0];
  expect(additional).toContain("<summary");
  expect(additional).not.toMatch(/<details\b[^>]*\bopen(?:=|\s|>)/);
  expect(additional).toMatch(/name="displayNameLatin"[^>]*value=""/);
  const both = render("en", "光", "Light");
  expect(both).not.toContain("<details");
  expect(both).toMatch(/name="displayName"[^>]*value="Light"/);
  expect(both).toMatch(/name="displayNameLatin"[^>]*value="光"/);
  expect(both).toContain(m.display_name_other_script_label());
  const secondOnly = render("en", "光", null);
  expect(secondOnly).toMatch(/name="displayName"[^>]*value=""/);
  expect(secondOnly).toMatch(/<details\b[^>]*\bopen[^>]*>.*name="displayNameLatin"[^>]*value="光"/);
  const japanese = render("ja", "光", "Light");
  expect(japanese).toMatch(/name="displayName"[^>]*value="光"/);
  expect(japanese).toMatch(/name="displayNameLatin"[^>]*value="Light"/);
  expect(japanese).toContain(m.display_name_romanized_label());
  const other = render("other", "光", null);
  expect(other).toMatch(/id="display-name-latin"/);
  expect(other).not.toContain("<details");
});

it.each([["ko", "김빛"], ["th", "แสง"]] as const)("previews the entered spelling and Latin supplement on %s screens", (locale, spelling) => {
  const html = renderToStaticMarkup(createElement(DisplayNameFields, {
    homeArea: "en", draft: { names: { displayName: "Light", displayNameLatin: spelling }, onChange: () => {} },
  }));
  const language = locale === "ko" ? m.language_name_ko() : m.language_name_th();
  expect(language).toBeTruthy();
  const row = html.match(/<p>.*?<\/p>/g)?.find(line => line.includes(language));
  expect(row).toContain("<bdi>" + spelling + "</bdi>");
  expect(row).toContain('<bdi dir="ltr">Light</bdi>');
});

it("isolates a right-to-left name from the byline handle, keeping list labels name-only", () => {
  const props = { handle: "writer", name: "اسم الكاتب", reader: true };
  expect(renderToStaticMarkup(createElement(AuthorLink, { ...props, byline: true }))).toBe("<bdi>اسم الكاتب</bdi> @writer");
  expect(renderToStaticMarkup(createElement(AuthorLink, props))).toBe("<bdi>اسم الكاتب</bdi>");
  expect(renderToStaticMarkup(createElement(AuthorLink, { handle: "writer", reader: true, byline: true }))).toBe("@writer");
});

it("isolates chat names while rendering handles as separate text", () => {
  const html = renderToStaticMarkup(createElement(ChatMessageView, {
    message: { id: "rtl-name", author: "writer", authorName: "اسم الكاتب", own: false, lang: "ar", parts: [], createdSeq: 1, changedSeq: 1,
      createdAt: "2030-01-01T12:00:00Z", edited: false, deleted: false, hidden: true, translation: null },
    ended: false, slug: "names", originals: true, grouped: false,
    calendar: { timeZone: "UTC", locale: "en", now: Date.parse("2030-01-01T12:00:00Z") }, self: "reader", onReport: () => {},
  }));
  expect(html).toContain("<bdi>اسم الكاتب</bdi> @writer</span>");
});

it("exposes the stable handle on a named author link and omits absent evidence fields", async () => {
  const html = await renderInRouter(() => createElement(AuthorLink, { handle: "writer", name: "اسم الكاتب" }));
  expect(html).toContain('title="@writer"');
  expect(html).toContain('href="/u/writer"');
  const evidence = renderToStaticMarkup(createElement(DisplayNameEvidence, { names: { displayName: null, displayNameLatin: "Writer" } }));
  expect(evidence.match(/<dd>/g)).toHaveLength(1);
  expect(evidence).toContain("<bdi>Writer</bdi>");
});
