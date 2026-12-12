import { renderEntryOrPlain, renderMarkdownResult, tryRenderEntry, tryRenderMarkdown, type RenderedEntry } from "./markdown.server";
import type { MentionTargets } from "./mentions-md.server";

// Footnote-id prefix. Vary by entry because a page displays multiple entries; render after the id is assigned.
// Passing lang prefixes translated bodies with `p-<id>-<lang>-`, avoiding collisions with source `p-<id>-` on the same page
// which contains both source and translated HTML for toggling.
export function entryIdPrefix(kind: "topic" | "reply", id: number, lang?: string): string {
  const base = kind === "topic" ? `p-${id}-` : `c-${id}-`;
  return lang ? `${base}${lang}-` : base;
}

// The source render (including restoration after an appeal). An unrenderable body still has a plain fallback; topics get a card version, replies never do.
export async function renderEntryHtml(kind: "topic" | "reply", id: number, body: string, lang: string, mentions: MentionTargets): Promise<RenderedEntry> {
  const opts = { idPrefix: entryIdPrefix(kind, id), lang, mentions, videoLinks: true };
  return kind === "topic" ? (await renderEntryOrPlain(body, { ...opts, mentions })) : (await renderMarkdownResult(body, { ...opts, mentions }));
}

// The saved render of the translation of a body (a topic body also gets the card version; a reply's translation has none). The id prefix is the one of the translation (p-<id>-<lang>-).
export async function renderTranslationHtml(kind: "topic" | "reply", id: number, lang: string, text: string, mentions: MentionTargets, machine = false): Promise<RenderedEntry> {
  const opts = { idPrefix: entryIdPrefix(kind, id, lang), headingIdPrefix: entryIdPrefix(kind, id), lang, mentions, translation: machine, videoLinks: true };
  return kind === "topic" ? (await renderEntryOrPlain(text, { ...opts, mentions })) : (await renderMarkdownResult(text, { ...opts, mentions }));
}

// The same, but null when the translation cannot be rendered (a human fix refuses it).
export async function tryRenderTranslationHtml(kind: "topic" | "reply", id: number, lang: string, text: string, mentions: MentionTargets, machine = false): Promise<RenderedEntry | null> {
  const opts = { idPrefix: entryIdPrefix(kind, id, lang), headingIdPrefix: entryIdPrefix(kind, id), lang, mentions, translation: machine, videoLinks: true };
  if (kind === "topic") return (await tryRenderEntry(text, { ...opts, mentions }));
  const html = (await tryRenderMarkdown(text, { ...opts, mentions }));
  return html === null ? null : { html, cardHtml: null, cardTruncated: false };
}
