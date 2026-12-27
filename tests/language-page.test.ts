import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createElement } from "react";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { afterEach, describe, expect, it, vi } from "vitest";
import Languages, { loader } from "~/routes/languages";
import { LocaleSwitcher } from "~/components/locale-switcher";
import { loader as markdownLoader } from "~/routes/languages-md";
import { testOperator } from "./helpers/operator";
import { languagePage } from "~/lib/language-page.server";
import { enabledLangs, previewLangs } from "~/lib/enabled-langs.server";
import { LANGS } from "~/lib/languages";
import { PRINCIPLES_LANGS } from "~/lib/principles-languages";
import { llmsTxt } from "~/lib/api/guides.server";
import { renderInRouter } from "./helpers/render-in-router";
import { parseBlocks } from "./helpers/md";
import { setTestLocale } from "./stubs/paraglide-runtime";
import { m } from "~/paraglide/messages.js";
import { routeElement } from "./helpers/route-fixtures";

vi.mock("~/paraglide/messages.js", async () => ({ m: (await import("./helpers/messages-json")).jsonMessages() }));
const temporary: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  setTestLocale("en");
  for (const directory of temporary.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

const tags = (page: ReturnType<typeof languagePage>, id: string) => page.groups.find(group => group.id === id)!.languages.map(lang => lang.tag);
const md = (path = "/languages.md", method = "GET") => markdownLoader({ request: new Request(`http://localhost${path}`, { method }) } as never);
const englishNote = "1. # Trial groups use *plain text* <here>\n| Group | Name |\n| --- | --- |";
const japaneseNote = "少人数のグループで試行を始めました。";

function configureLanguagesNote() {
  const directory = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "language-page-operator-"));
  temporary.push(directory);
  fs.cpSync("tests/fixtures/operator", directory, { recursive: true });
  const folder = path.join(directory, "languages-note");
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "en.md"), englishNote);
  fs.writeFileSync(path.join(folder, "ja.md"), japaneseNote);
  vi.stubEnv("TOMOLA_OPERATOR_DIR", directory);
}

describe("public language availability", () => {
  it("keeps the request menu available when only one interface language is enabled", async () => {
    const html = await renderInRouter(() => createElement(LocaleSwitcher), "/", undefined, { enabledLangs: ["en"] });
    expect(html).toContain('role="combobox"');
  });

  it("moves languages between groups when enabled and preview settings change, using the canonical inventories", () => {
    for (const env of [{ ENABLED_LANGS: "ja,en,ko", PREVIEW_LANGS: "ko" }, { ENABLED_LANGS: "en,fr", PREVIEW_LANGS: "fr" }, { ENABLED_LANGS: "en", PREVIEW_LANGS: "" }]) {
      vi.stubEnv("ENABLED_LANGS", env.ENABLED_LANGS);
      vi.stubEnv("PREVIEW_LANGS", env.PREVIEW_LANGS);
      const page = loader();
      expect(tags(page, "open")).toEqual(enabledLangs().filter(lang => !previewLangs().includes(lang)));
      expect(tags(page, "preview")).toEqual(previewLangs());
      expect(tags(page, "supported")).toEqual(LANGS.filter(lang => !enabledLangs().includes(lang)));
      expect(tags(page, "principles")).toEqual(PRINCIPLES_LANGS.filter(lang => !(LANGS as readonly string[]).includes(lang)));
      expect(new Set(page.groups.flatMap(group => group.languages.map(lang => lang.tag))).size).toBe(PRINCIPLES_LANGS.length);
    }
  });

  it.each(["ja", "en"] as const)("renders autonyms and names in %s, with a localized email draft and no member dependency", async locale => {
    setTestLocale(locale);
    vi.stubEnv("ENABLED_LANGS", "ja,en,ko");
    vi.stubEnv("PREVIEW_LANGS", "ko");
    const page = loader();
    const html = await renderInRouter(() => routeElement(Languages, { loaderData: page }), "/languages");
    const names = new Intl.DisplayNames([locale], { type: "language", languageDisplay: "standard" });
    const japaneseScriptNames = { "zh-Hans": m.language_name_zh_hans(), "zh-Hant": m.language_name_zh_hant() };
    for (const group of page.groups) {
      expect(html).toContain(`id="languages-${group.id}"`);
      for (const lang of group.languages) {
        expect(lang.nativeName).toBeTruthy();
        const expected = locale === "ja" && (lang.tag === "zh-Hans" || lang.tag === "zh-Hant") ? japaneseScriptNames[lang.tag] : names.of(lang.tag);
        expect(lang.name).toBe(expected);
        expect(html).toContain(`lang="${lang.tag}"`);
      }
    }
    const mail = new URL(page.mailto);
    expect(mail.pathname).toBe(testOperator.contactEmail);
    expect(mail.searchParams.get("subject")).toBe(m.languages_request_subject());
    expect(mail.searchParams.get("body")).toBe(m.languages_request_body());
    expect(mail.search).not.toContain("+");
    expect(mail.searchParams.get("body")!.trim().split("\n")).toHaveLength(4);
    expect(html).toContain('href="mailto:');
    expect(html).toContain('href="/principles#s2"');
  });

  it("omits empty groups on the screen and serves the same availability as public Markdown without request totals", async () => {
    vi.stubEnv("ENABLED_LANGS", LANGS.join(","));
    vi.stubEnv("PREVIEW_LANGS", "");
    const page = loader();
    const html = await renderInRouter(() => routeElement(Languages, { loaderData: page }), "/languages");
    expect(html).not.toContain('id="languages-preview"');
    expect(html).not.toContain('id="languages-supported"');
    const response = md();
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex");
    const blocks = parseBlocks(await response.text());
    expect(blocks).toHaveLength(1);
    expect(blocks[0].fm).toMatchObject({ type: "page", id: "languages", lang: "en" });
    expect(Object.keys(blocks[0].fm).some(key => /count|total|popular/.test(key))).toBe(false);
    for (const lang of page.groups.flatMap(group => group.languages)) expect(blocks[0].body).toContain(`- ${lang.nativeName} — ${lang.name}`);
    expect(blocks[0].body).toContain(page.mailto);
    expect(llmsTxt()).toContain("/languages.md");
  });

  it("places the localized operator note between the trial heading and the language list", async () => {
    configureLanguagesNote();
    vi.stubEnv("ENABLED_LANGS", "ja,en,ko");
    vi.stubEnv("PREVIEW_LANGS", "ko");
    setTestLocale("ja");
    const page = loader();
    expect(page.groups.filter(group => group.note).map(group => [group.id, group.note])).toEqual([["preview", japaneseNote]]);
    const html = await renderInRouter(() => routeElement(Languages, { loaderData: page }), "/languages");
    const trial = page.groups.find(group => group.id === "preview")!;
    expect(html).toContain(`>${trial.title}</h2><p>${japaneseNote}</p><ul`);
    const body = parseBlocks(await md("/languages.md?lang=ja").text())[0].body;
    expect(body).toContain(`## ${trial.title}\n\n${japaneseNote}\n\n- ${trial.languages[0].nativeName}`);
  });

  it("renders Markdown punctuation in the operator note as plain text in both formats", async () => {
    configureLanguagesNote();
    vi.stubEnv("ENABLED_LANGS", "ja,en,ko");
    vi.stubEnv("PREVIEW_LANGS", "ko");
    const page = loader();
    const html = await renderInRouter(() => routeElement(Languages, { loaderData: page }), "/languages");
    expect(html).toContain(`<p>${englishNote.replace("<here>", "&lt;here&gt;")}</p>`);
    const body = parseBlocks(await md("/languages.md?lang=ko").text())[0].body;
    const nodes = unified().use(remarkParse).use(remarkGfm).parse(body).children;
    const localizedTrial = languagePage("ko").groups.find(group => group.id === "preview")!;
    const headingIndex = nodes.findIndex(node => node.type === "heading" && node.children[0]?.type === "text" && node.children[0].value === localizedTrial.title);
    expect(headingIndex).toBeGreaterThanOrEqual(0);
    expect(nodes[headingIndex + 1]).toMatchObject({ type: "paragraph", children: [{ type: "text", value: englishNote.replaceAll("\n", " ") }] });
    expect(nodes[headingIndex + 2]?.type).toBe("list");
  });

  it.each([["the directory is absent", false], ["no languages are in trial", true]])("omits the operator note when %s", async (_condition, hasNote) => {
    if (hasNote) configureLanguagesNote();
    vi.stubEnv("ENABLED_LANGS", "ja,en,ko");
    vi.stubEnv("PREVIEW_LANGS", hasNote ? "" : "ko");
    const page = loader();
    const trial = page.groups.find(group => group.id === "preview")!;
    expect(trial.note).toBeNull();
    const html = await renderInRouter(() => routeElement(Languages, { loaderData: page }), "/languages");
    const body = parseBlocks(await md().text())[0].body;
    if (hasNote) {
      expect(html).not.toContain('id="languages-preview"');
      expect(body).not.toContain(`## ${trial.title}`);
      expect(html).not.toContain("Trial groups");
      expect(body).not.toContain("Trial groups");
    } else {
      expect(html).toContain(`>${trial.title}</h2><ul`);
      expect(body).toContain(`## ${trial.title}\n\n- ${trial.languages[0].nativeName}`);
    }
  });

  it("supports translated Markdown, HEAD and strict language/method validation", async () => {
    expect(parseBlocks(await md("/languages.md?lang=ja").text())[0].fm.lang).toBe("ja");
    expect(md("/languages.md?lang=unknown").status).toBe(400);
    const head = md("/languages.md", "HEAD");
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    expect(md("/languages.md", "POST").status).toBe(405);
  });
});
