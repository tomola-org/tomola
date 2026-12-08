import type { Db } from "./db/client.server";
import { markdownTask } from "./markdown-budget.server";
import { resolveSourceMentions } from "./mentions.server";
import { prepareResponsePostTranslation } from "./response-line.server";
import { postTerminologyBodies, postTranslationTermsFor } from "./translation-terms.server";
import { titleBodyContext } from "./translation-terms";
import { getGlossaryVersion, loadGlossary, matchMemberGlossary } from "./translations.server";
import type { Lang, SourceLang } from "./languages";

export async function glossaryFor(db: Db, from: SourceLang, to: Lang, text: string) {
  const rows = from === "other" ? [] : await loadGlossary(db, from, to);
  return { hints: matchMemberGlossary(rows, text, from, to), version: rows.length > 0 ? await getGlossaryVersion(db) : null };
}

type Source = Parameters<typeof postTranslationTermsFor>[1] & { lang: SourceLang };
type Body = NonNullable<Parameters<typeof postTerminologyBodies>[1]>;
type Terms = Awaited<ReturnType<typeof postTranslationTermsFor>>;
type Response = Awaited<ReturnType<typeof prepareResponsePostTranslation>>;

export async function contextualTitleRequest(entry: Source, title: string, terms: Terms, body?: Body) {
  const context = postTerminologyBodies(entry, body);
  return {
    ...terms,
    titleBodyContext: titleBodyContext(context.body, context.translation, title),
    protectedContext: {
      ...terms.protectedContext,
      titleBodyContext: await markdownTask("protectedTitleBodyContext", [context.body, context.translation, title]),
    },
  };
}

export async function postTranslationMaterial(db: Db, entry: Source, lang: Lang) {
  const response = entry.kind === "topic" ? await prepareResponsePostTranslation(db, entry.body, entry.lang, lang) : null;
  const terms = await postTranslationTermsFor(db, entry, lang);
  return { response, terms };
}

export async function postTranslationField(
  db: Db, entry: Source, lang: Lang, field: "body" | "title", text: string,
  material: { response: Response; terms: Terms },
  options: { mentionEntryId?: number; titleRequest?: () => ReturnType<typeof contextualTitleRequest> } = {},
) {
  const response = field === "body" ? material.response : null;
  const glossary = await glossaryFor(db, entry.lang, lang, response?.body ?? text);
  const source = field === "body" ? await resolveSourceMentions(db, entry.body, options.mentionEntryId) : null;
  const context = options.titleRequest ? await options.titleRequest() : material.terms;
  return {
    request: { text, field, from: entry.lang, to: lang, glossary: glossary.hints, ...context,
      ...(source?.mentions.length ? { mentions: source.mentions } : {}) },
    glossaryVersion: glossary.version,
    source,
    response,
  };
}
