import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createStaticHandler, createStaticRouter, StaticRouterProvider, type StaticHandlerContext } from "react-router";
import { describe, expect, it, vi } from "vitest";
import EntryEditReview from "~/routes/mcp-entry-edit";
import { entryEditDiff } from "~/lib/entry-edit-diff.server";
import { m } from "~/paraglide/messages.js";

vi.mock("~/paraglide/messages.js", async () => ({ m: (await import("./helpers/messages-json")).jsonMessages() }));

type Props = Parameters<typeof EntryEditReview>[0];
const current = { id: 1, kind: "topic" as const, title: "Old title", lang: "en" as const };
const content = { title: null, body: "The nearby house is large.", lang: "en" as const };
const loaderData: Props["loaderData"] = {
  id: 1, version: 1, current, content, back: "/t/1", clientName: "Test editor", clientKey: "test-editor",
  createdAt: "2026-01-01T00:00:00.000Z", diff: entryEditDiff("The nearby house is small.", content.body),
};

async function render(data: Props["loaderData"] = loaderData, actionData?: Props["actionData"]) {
  const routes = [{ path: "/mcp/entry-edits/1", Component: () => createElement(EntryEditReview, { loaderData: data, actionData } as Props) }];
  const handler = createStaticHandler(routes);
  const context = await handler.query(new Request("http://localhost/mcp/entry-edits/1")) as StaticHandlerContext;
  return renderToStaticMarkup(createElement(StaticRouterProvider, { router: createStaticRouter(routes, context), context, hydrate: false }));
}

describe("MCP edit review", () => {
  it("puts the separate native submission forms before the changes with a single body field", async () => {
    const html = await render();
    expect(html.match(/<h1\b/g)).toHaveLength(1);
    expect(html.match(/<form\b/g)).toHaveLength(2);
    expect(html.match(/<button\b(?=[^>]*name="intent")(?=[^>]*value="apply")[^>]*>/g)).toHaveLength(1);
    expect(html.match(/<input\b(?=[^>]*type="hidden")(?=[^>]*name="body")[^>]*>/g)).toHaveLength(1);
    expect(html).toContain(`value="${content.body}"`);
    expect(html).toContain(m.mcp_entry_edit_discard());
    expect(html).not.toContain(m.draft_delete());
    const actions = html.match(/<aside\b[\s\S]*?<\/aside>/)![0];
    expect(actions).toContain(m.mcp_entry_apply());
    expect(actions).toContain(m.mcp_entry_edit_discard());
    expect(actions).toContain(m.cancel());
    expect(html.indexOf("</aside>")).toBeLessThan(html.indexOf(m.signing_edit_changes()));
    expect(html).not.toContain(`>${m.field_body()} ·`);
    expect(html).not.toContain(m.signing_unchanged());
    expect(html).toMatch(/<ins\b[^>]*>[\s\S]*?large<\/ins>/);
    expect(html).toMatch(/<del\b[^>]*>[\s\S]*?small<\/del>/);
    expect(html).toContain(m.draft_untitled());
    expect(html).toMatch(/<details(?![^>]*\bopen\b)[^>]*><summary[^>]*>[^<]+<\/summary><pre/);
    expect(html.indexOf(m.preview())).toBeLessThan(html.indexOf(m.mcp_entry_edit_full()));
  });

  it("hides apply for a stale entry or an application conflict", async () => {
    for (const html of [await render({ ...loaderData, current: null, content: null, diff: null }), await render(loaderData, { error: "edit_conflict" }), await render(loaderData, { error: "locked" })]) {
      expect(html).not.toContain('value="apply"');
      expect(html).not.toContain('name="body"');
      expect(html).toContain(m.mcp_entry_proposal_conflict());
      expect(html).toContain(m.mcp_entry_edit_discard());
      expect(html).toContain(m.cancel());
    }
  });

  it("shows metadata changes and the unchanged-body notice", async () => {
    const html = await render({ ...loaderData, content: { ...content, lang: "ja" }, diff: entryEditDiff(content.body, content.body) });
    expect(html).toMatch(new RegExp(`>${m.field_body()}<\\/p>\\s*<p>${m.signing_unchanged()}`));
    expect(html).toContain(m.report_field_title());
    expect(html).toContain(m.draft_untitled());
    expect(html).toContain(" → ");
    const addedTitle = await render({ ...loaderData, current: { ...current, title: null }, content: { ...content, title: "New title" }, diff: entryEditDiff(content.body, content.body) });
    expect(addedTitle).toContain(m.draft_untitled());
    expect(addedTitle).toMatch(/<ins\b[^>]*>[\s\S]*?New title<\/ins>/);
    expect(addedTitle).toMatch(new RegExp(`>${m.field_body()}<\\/p>\\s*<p>${m.signing_unchanged()}`));
  });

  it("makes whitespace-only marks visible", async () => {
    const body = "The nearby house is  large.";
    const html = await render({ ...loaderData, content: { ...content, title: current.title, body }, diff: entryEditDiff(content.body, body) });
    expect(html).toMatch(/<ins\b[^>]*><span[^>]*>[^<]*<\/span>[^\s<]+<\/ins>/u);
  });

  it("labels invisible characters in changed text while preserving unchanged and submitted text", async () => {
    const shared = "Unchanged \u200b\u202e\u202c text.\n".repeat(30);
    const before = shared + "Original \u200b\u202e\u202c\u0007\u2028.";
    const body = shared + "Edited 👩🏽‍💻 \ufeff\u00ad\u000b\u202d\u2029.";
    const html = await render({ ...loaderData, content: { ...content, body }, diff: entryEditDiff(before, body) });
    const section = html.match(/<section\b[\s\S]*?<\/section>/)![0];
    const deleted = section.match(/<del\b[^>]*>(?:(?!<\/del>)[\s\S])*?Original[\s\S]*?<\/del>/)![0];
    const inserted = section.match(/<ins\b[^>]*>(?:(?!<\/ins>)[\s\S])*?Edited[\s\S]*?<\/ins>/)![0];
    for (const code of ["200B", "202E", "202C", "0007", "2028"]) expect(deleted).toContain(`U+${code}</span>`);
    for (const code of ["FEFF", "00AD", "000B", "202D", "2029"]) expect(inserted).toContain(`U+${code}</span>`);
    for (const char of "\u200b\u202e\u202c\u0007\u2028") expect(deleted).not.toContain(char);
    for (const char of "\ufeff\u00ad\u000b\u202d\u2029") expect(inserted).not.toContain(char);
    expect(inserted).toContain("👩🏽‍💻");
    expect(inserted).not.toContain("U+200D");
    expect(section).toMatch(/<details\b[\s\S]*?Unchanged \u200b\u202e\u202c text\.[\s\S]*?<\/details>/u);
    expect(section).toMatch(/<\/details>Unchanged \u200b\u202e\u202c text\./u);
    expect(html).toContain(`name="body" value="${body}"`);
    expect(html.match(/<pre\b[^>]*>([\s\S]*?)<\/pre>/)?.[1]).toBe(body);
  });

  it("labels invisible title characters and preserves emoji joiners", async () => {
    const title = "Edited 👩🏽‍💻 ❤️‍🔥 \u200d\u200b";
    const html = await render({ ...loaderData, current: { ...current, title: "Original 👨‍💻 \u202e" }, content: { ...content, title } });
    expect(html).toMatch(/<del\b[^>]*>(?:(?!<\/del>)[\s\S])*?Original 👨‍💻 [\s\S]*?U\+202E<\/span><\/del>/u);
    expect(html).toMatch(/<ins\b[^>]*>(?:(?!<\/ins>)[\s\S])*?Edited 👩🏽‍💻 ❤️‍🔥 [\s\S]*?U\+200D<\/span>[\s\S]*?U\+200B<\/span><\/ins>/u);
    expect(html).toContain(`name="title" value="${title}"`);
  });

  it("shows both whitespace marks and invisible control labels in the same change", async () => {
    const before = "Keep the words here.", body = "Keep \u200b\t the words here.";
    const html = await render({ ...loaderData, content: { ...content, body }, diff: entryEditDiff(before, body) });
    expect(html).toMatch(/<ins\b[^>]*>(?:(?!<\/ins>)[\s\S])*?U\+200B<\/span>[^\s<]+<\/ins>/u);
  });

  it("labels non-ASCII spaces in whitespace-only changes and retains them in visible text", async () => {
    const body = "The nearby house is\u00a0\u3000large.";
    const title = "New\u00a0title\u3000here";
    const html = await render({ ...loaderData, content: { ...content, body, title }, diff: entryEditDiff(content.body, body) });
    const inserted = [...html.matchAll(/<ins\b[^>]*>([\s\S]*?)<\/ins>/gu)].map(match => match[1]);
    expect(inserted.filter(mark => mark.includes("U+00A0") && mark.includes("U+3000"))).toHaveLength(1);
    expect(inserted.find(mark => mark.includes("U+3000"))).not.toMatch(/[\u00a0\u3000]/u);
    expect(inserted.some(mark => mark.includes(title))).toBe(true);
    expect(html).toContain(`name="body" value="${body}"`);
    expect(html).toContain(`name="title" value="${title}"`);
    expect(html.match(/<pre\b[^>]*>([\s\S]*?)<\/pre>/)?.[1]).toBe(body);
  });

  it.each(["ins", "del"])("preserves indentation in visible %s text while labeling invisible controls", async tag => {
    const shared = "Keep this paragraph.\n";
    const paragraph = "\u3000新しい段落の文。\u200b\u2028\u2029次の行。";
    const before = tag === "ins" ? shared : shared + paragraph;
    const body = tag === "ins" ? shared + paragraph : shared;
    const html = await render({ ...loaderData, content: { ...content, title: current.title, body }, diff: entryEditDiff(before, body) });
    const marked = [...html.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "gu"))]
      .map(match => match[1]).find(mark => mark.includes("新しい段落の文。"));
    expect(marked).toContain("\u3000新しい段落の文。");
    expect(marked).not.toContain("U+3000");
    for (const code of ["200B", "2028", "2029"]) expect(marked).toContain(`U+${code}</span>`);
  });
});
