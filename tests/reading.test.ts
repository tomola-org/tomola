import { describe, expect, it } from "vitest";
import { decorateFigureHtml } from "~/lib/figure-display.server";
import type { FigureLabelResult } from "~/lib/figure";
import { renderMarkdown } from "~/lib/markdown.server";
import { readingInfo, readingVersions } from "~/lib/reading.server";
import { renderEntryHtml, renderTranslationHtml, tryRenderTranslationHtml } from "~/lib/entries.server";
import type { EntryDisplay } from "~/lib/entry-display.server";
import { markdownQuote } from "~/lib/quote-reply";

describe("reading metadata", () => {
  it("quotes every selected line including blank lines and normalizes line endings", () => {
    expect(markdownQuote("First\r\n\r\nSecond\rThird")).toBe("> First\n> \n> Second\n> Third");
  });
  it("extracts h2/h3 anchors and escaped inline text, excluding other depths and footnotes", async () => {
    const html = (await renderMarkdown("# Title\n\n## A & **B** <span>text</span>\n\n### `code`\n\n#### Deep\n\ntext[^1]\n\n[^1]: note", { idPrefix: "p-2-" }));
    expect(readingInfo(html, "en").headings).toEqual([
      { id: "p-2-h-2", depth: 2, text: "A & B text" },
      { id: "p-2-h-3", depth: 3, text: "code" },
    ]);
  });

  it("does not read heading prefixes inside quoted attribute values as tags, in linear time", async () => {
    const title = "<h2 ".repeat(60000);
    const hostile = `<p><a href="https://example.com" title="${title}">x</a></p><h2 id="p-1-h-1">Real</h2>`;
    const started = performance.now();
    expect(readingInfo(hostile, "en").headings).toEqual([{ id: "p-1-h-1", depth: 2, text: "Real" }]);
    // Quadratic extraction takes seconds at this size; linear takes a few milliseconds.
    expect(performance.now() - started).toBeLessThan(1000);

    const rendered = (await renderMarkdown(`[x](https://example.com "${"<h2".repeat(16000)}")\n\n## After`, { idPrefix: "p-1-" }));
    const renderedStarted = performance.now();
    expect(readingInfo(rendered, "en").headings.map(heading => heading.text)).toEqual(["After"]);
    expect(performance.now() - renderedStarted).toBeLessThan(1000);
  });

  it("keeps a heading whole when a link title inside it contains a closing heading tag", async () => {
    const html = (await renderMarkdown('## Before [link](https://example.com "</h2><h3 id=\'p-1-h-9\'>") after\n\n### Next', { idPrefix: "p-1-" }));
    const headings = readingInfo(html, "en").headings;
    expect(headings.map(({ id, depth }) => ({ id, depth }))).toEqual([{ id: "p-1-h-1", depth: 2 }, { id: "p-1-h-2", depth: 3 }]);
    expect(headings[0].text).toContain("after");
    expect(headings[1].text).toBe("Next");
  });

  it.each(["ja", "zh-Hans", "zh-Hant", "ko"])("counts %s characters and ignores markup and whitespace", lang => {
    expect(readingInfo(`<p>${"あ".repeat(1000)}</p>`, lang).minutes).toBe(2);
    expect(readingInfo(`<p>${"あ".repeat(1001)}</p>`, lang).minutes).toBe(3);
    expect(readingInfo(`<p>${"😀".repeat(1000)} \n </p>`, lang).minutes).toBe(2);
  });

  it("counts words across block boundaries without breaking words at inline formatting", () => {
    expect(readingInfo(`<p>${"word ".repeat(440)}</p>`, "en").minutes).toBe(2);
    expect(readingInfo(`<p>${"word ".repeat(440)}</p><p><em>fin</em>al</p>`, "en").minutes).toBe(3);
    expect(readingInfo("", "en").minutes).toBe(0);
  });

  it("keeps a single estimate for short articles", async () => {
    expect(readingInfo(await renderMarkdown("A short **article**."), "en")).toStrictEqual({ headings: [], minutes: 1 });
  });

  it("counts the rendered footnotes only in the full estimate", async () => {
    const html = await renderMarkdown("文".repeat(750) + "[^n]\n\n[^n]: " + "注".repeat(9000));
    expect(readingInfo(html, "ja")).toStrictEqual({ headings: [], minutes: 2, fullMinutes: 20 });
  });

  it("excludes whole folds, including summaries, nested folds, quotes and list items", async () => {
    const prose = "word ".repeat(200);
    const html = await renderMarkdown([
      "body ".repeat(440),
      `:::details[Closed]\n${prose}\n:::`,
      `::::details[Outer]{open}\n${prose}\n\n:::details[Inner]\n${prose}\n:::\n::::`,
      `> :::details[Quote]{open}\n> ${prose}\n> :::`,
      `- :::details[List]\n  ${prose}\n  :::`,
    ].join("\n\n"));
    expect(html.match(/<details(?: open)?>/g)).toHaveLength(5);
    expect(readingInfo(html, "en")).toStrictEqual({ headings: [], minutes: 2, fullMinutes: 7 });
  });

  it.each([
    [1000, 1000, undefined], // Two minutes apart.
    [1000, 1001, 5],         // Three minutes after rounding.
    [13500, 1500, 30],       // Exactly ten percent.
    [14000, 1500, undefined],
  ])("checks both thresholds after rounding %i body and %i note characters", (body, notes, fullMinutes) => {
    const html = `<p>${"文".repeat(body)}</p><section data-footnotes>${"注".repeat(notes)}</section>`;
    const info = readingInfo(html, "ja");
    expect(info.minutes).toBe(body / 500);
    if (fullMinutes === undefined) expect(info).not.toHaveProperty("fullMinutes");
    else expect(info.fullMinutes).toBe(fullMinutes);
  });

  it.each([[749, 6], [750, 2]])("checks the quarter boundary before rounding and without notes (%i outside)", (outside, minutes) => {
    const html = `<p>${"文".repeat(outside)}</p><details>${"内".repeat(3000 - outside)}</details><section data-footnotes>${"注".repeat(1500)}</section>`;
    expect(readingInfo(html, "ja")).toStrictEqual({ headings: [], minutes, fullMinutes: 9 });
  });

  it("keeps the notes added to translated figures out of the body, but in the full estimate", async () => {
    const id = "a".repeat(64);
    const image = `[![Alt](/media/${id}-320x180.webp)](/media/${id}-320x180.webp)`;
    const label: FigureLabelResult = { source: "label ".repeat(330), translation: "word ".repeat(330), status: "external", reason: "does_not_fit" };
    const decorated = async (...parts: string[]) => {
      const html = await renderMarkdown(parts.join("\n\n"));
      const shown = decorateFigureHtml(html, html, new Map([[id, { hasImage: true, results: [label] }]]), "en");
      expect(shown.split("data-figure-fallback")).toHaveLength(html.split("<img").length);
      return { before: readingInfo(html, "en"), after: readingInfo(shown, "en") };
    };
    const body = "body ".repeat(800);
    const plain = await decorated(body, image, body);
    expect(plain.before).toStrictEqual({ headings: [], minutes: 8 });
    expect(plain.after).toStrictEqual({ headings: [], minutes: 8, fullMinutes: 11 });
    // A figure inside a fold or a footnote is skipped once, together with its container.
    const nested = await decorated(body, `:::details[More]\n${body}\n\n${image}\n:::`, "Note.[^n]", `[^n]: ${image}`);
    expect(nested.before.minutes).toBe(4);
    expect(nested.after.minutes).toBe(4);
    expect((await decorated(image)).after).toStrictEqual({ headings: [], minutes: 0 });
    // Folds that hold most of the prose count as body text, but their figure notes still do not.
    const folded = await decorated("Short.", `:::details[Most]\n${body}\n\n${image}\n:::`);
    expect(folded.before.minutes).toBe(4);
    expect(folded.after.minutes).toBe(4);
  });

  it("leaves unclosed folds and literal details tags in the body", async () => {
    const prose = "word ".repeat(880);
    const body = "body ".repeat(440);
    const code = await renderMarkdown(`${body}\n\n\`<details>\` ${prose} \`</details>\``);
    const titles = await renderMarkdown(`${body}[x](https://example.org "<details>") ${prose}[y](https://example.org "</details>")`);
    expect(readingInfo(code, "en")).toStrictEqual({ headings: [], minutes: 7 });
    expect(readingInfo(titles, "en")).toStrictEqual({ headings: [], minutes: 7 });
    expect(readingInfo(`${body}<details open>${prose}`, "en")).toStrictEqual({ headings: [], minutes: 6 });
  });

  it("scans a megabyte of folded HTML without exhausting the stack", () => {
    const html = `<p>${"body ".repeat(70000)}</p><details><summary>More</summary><p>${"word ".repeat(150000)}</p></details>`;
    expect(readingInfo(html, "en")).toStrictEqual({ headings: [], minutes: 319, fullMinutes: 1001 });
  });

  it("uses each version's HTML and language for its metadata", async () => {
    const body = (await renderEntryHtml("topic", 5, `## Original\n\n${"あ".repeat(1500)}`, "ja", new Map())).html;
    const translation = (await renderTranslationHtml("topic", 5, "en", `## Translated\n\n${"word ".repeat(1100)}`, new Map())).html;
    const older = (await tryRenderTranslationHtml("topic", 5, "en", "## Earlier\n\nShort.[^n]\n\n[^n]: " + "note ".repeat(660), new Map()))!.html;
    const display: EntryDisplay = {
      shown: "translation", pending: false,
      translation: { lang: "en", kind: "primary", engine: "fake", model: null, fallback: false, stale: false, html: translation, title: null, headline: null, reportNotice: null,
        older: { kind: "human", engine: null, model: null, html: older, title: null, headline: null } },
    };
    const info = readingVersions(body, "ja", display);
    expect(info.original.minutes).toBe(4);
    expect(info.translation?.minutes).toBe(6);
    expect(info.older?.minutes).toBe(1);
    expect(info.older?.fullMinutes).toBe(4);
    expect([info.original, info.translation!, info.older!].map(version => version.headings[0].id)).toEqual(["p-5-h-1", "p-5-h-1", "p-5-h-1"]);
    expect(info.translation?.headings[0].text).toBe("Translated");
  });
});
