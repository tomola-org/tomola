import { isEnabledLang } from "./enabled-langs.server";
import type { Lang } from "./languages";
import type { LlmEnv } from "./llm/types";
import { AUTHOR_TERMS_MAX, AUTHOR_TERM_SOURCE_MAX, AUTHOR_TERM_TRANSLATION_MAX, authorTermDeclarations, authorTermLine, hasAuthorDeclaration } from "./translation-terms";

export type AuthoredTerm = { lang: string; source: string; translation: string };
type Source = { lang: string; title?: string | null; body: string; translationTerms?: readonly AuthoredTerm[] | null };

export type TermState = "used" | "absent" | "written" | "over_limit";
export type TermInputError = "invalid_term" | "term_too_long" | "term_absent" | "term_limit" | "term_conflict";
export type TermChange = { source: string; translation: string | null; expected: string | null | undefined };
export type TermRow = AuthoredTerm & { state: TermState };

export function authoredTranslationTerms(source: Source, to: Lang, declarationBody: string, env?: LlmEnv) {
  const declarations = authorTermDeclarations(declarationBody, to);
  const allowed = to !== source.lang && isEnabledLang(to, env);
  const title = source.title?.normalize("NFC");
  const body = source.body.normalize("NFC");
  let remaining = AUTHOR_TERMS_MAX - declarations.length;
  const rows: TermRow[] = (source.translationTerms ?? []).filter(term => term.lang === to).map(term => {
    const word = term.source.normalize("NFC");
    const state = !title?.includes(word) && !body.includes(word) ? "absent" : hasAuthorDeclaration(declarations, word, to) ? "written"
      : remaining <= 0 ? "over_limit" : "used";
    if (state === "used") remaining--;
    return { ...term, state };
  });
  const active = allowed ? rows.filter(term => term.state === "used") : [];
  const lines = active.map(term => authorTermLine(term.source, term.translation, to));
  return { declarations, rows, active, lines, canStore: allowed && rows.length + declarations.length <= AUTHOR_TERMS_MAX };
}

// A term is one line of plain text. Brackets, angle brackets, backticks and
// backslashes would allow Markdown links, HTML, code or escapes.
function termText(raw: string, max: number): { value: string } | { error: TermInputError } {
  const value = raw.normalize("NFC").trim();
  if (Array.from(value).length > max) return { error: "term_too_long" };
  if (!value || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) || /[\x60<>\[\]\\@]|^~{3}|(?:\b[a-z][a-z\d+.-]*:\/\/|\bwww\.)/iu.test(value)) return { error: "invalid_term" };
  return { value };
}

export function changeAuthoredTerm(source: Source, lang: Lang, declarationBody: string, change: TermChange, env?: LlmEnv): { terms: AuthoredTerm[] } | { error: TermInputError } {
  const terms = [...(source.translationTerms ?? [])];
  const normalized = change.source.normalize("NFC").trim();
  const index = terms.findIndex(term => term.lang === lang && term.source.normalize("NFC") === normalized);
  if ((terms[index]?.translation ?? null) !== change.expected) return { error: "term_conflict" };
  if (change.translation === null) {
    if (index !== -1) terms.splice(index, 1);
    return { terms };
  }
  const original = termText(change.source, AUTHOR_TERM_SOURCE_MAX);
  if ("error" in original) return original;
  const translated = termText(change.translation, AUTHOR_TERM_TRANSLATION_MAX);
  if ("error" in translated) return translated;
  const term = { lang, source: original.value, translation: translated.value };
  if (index < 0) terms.push(term);
  else terms[index] = term;
  const result = authoredTranslationTerms({ ...source, translationTerms: terms }, lang, declarationBody, env);
  if (result.rows.find(row => row.source === term.source)?.state === "absent") return { error: "term_absent" } as const;
  if (!result.canStore) return { error: "term_limit" } as const;
  return { terms };
}
