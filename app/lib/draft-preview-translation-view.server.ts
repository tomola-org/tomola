import type { Db } from "./db/client.server";
import { draftTranslationStatus, type TranslationDraft } from "./draft-translations.server";
import type { EntryDisplay } from "./entry-display.server";
import { renderTranslationHtml } from "./entries.server";
import { headlineFromBody } from "./headline.server";
import type { Lang } from "./languages";
import { FLAG_STRUCTURE_MISMATCH } from "./llm/flags";
import { withMarkdownPersistedRead } from "./markdown-budget.server";
import { resolveMentionTargets } from "./mentions.server";
import { authoredTermsFor } from "./translation-terms.server";
import { typesetText } from "./typeset-text";
import { prepareVideoCardDisplay } from "./video-cards.server";

export async function draftPreviewTranslationView(db: Db, draft: TranslationDraft, lang: Lang, query: URLSearchParams) {
  const { state, current, older, canCarry } = await draftTranslationStatus(db, draft, lang);
  const earlier = query.get("earlier") === "1" && state !== "pending" && !!older;
  const pair = state === "current" ? current : earlier ? older : null;
  let translation: EntryDisplay["translation"] = null;
  if (pair) {
    const { body, title } = pair;
    const rendered = await withMarkdownPersistedRead(async () => {
      const targets = await resolveMentionTargets(db, draft.body);
      const html = (await renderTranslationHtml("topic", draft.id, lang, body.text, targets, true)).html;
      return { html, headline: title ? null : await headlineFromBody(body.text) };
    });
    const html = (await prepareVideoCardDisplay(db, [rendered.html]))(rendered.html, lang);
    translation = {
      ...rendered, html, lang, kind: "primary", engine: body.engine, model: body.model, fallback: body.fallback, stale: false,
      structureMismatch: body.flags.includes(FLAG_STRUCTURE_MISMATCH),
      title: title ? { text: typesetText(title.text, lang), kind: "primary", stale: false } : null,
      older: null, reportNotice: null,
    };
  }
  const display: EntryDisplay = {
    shown: translation && !query.getAll("orig").includes(String(draft.id)) ? "translation" : "original",
    translation, pending: false,
  };
  const { rows, declarations } = authoredTermsFor(draft, lang);
  return { state, canCarry, earlier, hasOlder: !!older, lang, display, terms: { rows, declarations } };
}
