import { Form, useLocation } from "react-router";
import { Button } from "./ui/button";
import { draftTranslationSearch } from "./draft-translation-controls";
import type { TermInputError, TermRow } from "~/lib/authored-translation-terms.server";
import type { Lang, SourceLang } from "~/lib/languages";
import { languageLabel } from "~/lib/language-label";
import { AUTHOR_TERMS_MAX } from "~/lib/translation-terms";
import { m } from "~/paraglide/messages.js";

export type TermFeedback = { status: TermInputError | "limited"; source: string; translation: string; resetAt?: string };

export const termBaselineField = (source: string) => `expected:${source.normalize("NFC").trim()}`;

export function DraftTranslationTerms({ lang, sourceLang, rows, declarations, feedback }: {
  lang: Lang; sourceLang: SourceLang; rows: TermRow[]; declarations: string[]; feedback?: TermFeedback;
}) {
  const { pathname, search } = useLocation();
  const query = new URLSearchParams(search);
  const action = (intent: string) => `${pathname}${draftTranslationSearch(search, lang, ["translationAction", intent])}`;
  const stateLabels = { absent: m.draft_terms_absent, written: m.draft_terms_shadowed, over_limit: m.draft_terms_limit };
  const errors = {
    invalid_term: m.draft_terms_invalid,
    term_too_long: m.draft_terms_length,
    term_absent: m.draft_terms_absent,
    term_limit: m.draft_terms_limit,
    term_conflict: m.draft_terms_conflict,
    limited: m.error_rate_limited,
  };
  return <details id="draft-translation-terms" open={query.get("terms") === "open" || !!feedback || undefined} className="min-w-0 w-full ui-help">
    <summary className="link-ui cursor-pointer underline">{m.draft_terms_label()}</summary>
    <div className="space-y-3 py-2">
      {(rows.length > 0 || declarations.length > 0) && <ul className="space-y-1">
        {declarations.map(line => <li key={line} className="break-words"><span lang={sourceLang}>{line}</span> <span className="ui-meta text-muted-foreground">{m.draft_terms_in_text()}</span></li>)}
        {rows.map(row => <li key={row.source} className="flex flex-wrap items-baseline gap-x-2">
          <span className="min-w-0 break-words"><span lang={sourceLang}>{row.source}</span> → <span lang={lang}>{row.translation}</span></span>
          {row.state !== "used" && <span className="ui-meta text-muted-foreground">{stateLabels[row.state]()}</span>}
          <Form method="post" action={action("remove-term")} preventScrollReset>
            <input name="source" type="hidden" value={row.source} />
            <input name="expected" type="hidden" value={row.translation} />
            <Button type="submit" size="xs" variant="ghost" aria-label={`${m.draft_terms_remove()} ${row.source}`}>{m.draft_terms_remove()}</Button>
          </Form>
        </li>)}
      </ul>}
      <Form method="post" action={action("set-term")} className="space-y-2" preventScrollReset>
        <input name="expected" type="hidden" value="" />
        {rows.map(row => <input key={row.source} name={termBaselineField(row.source)} type="hidden" value={row.translation} />)}
        <div className="flex flex-wrap items-end gap-2">
          <label className="min-w-0 grow basis-36">{m.draft_terms_source()}
            <input name="source" lang={sourceLang} required defaultValue={feedback?.source} className="mt-1 w-full rounded border bg-background px-2 py-1 text-foreground" />
          </label>
          <label className="min-w-0 grow basis-36">{m.draft_terms_translation({ language: languageLabel(lang) })}
            <input name="term" lang={lang} required defaultValue={feedback?.translation} className="mt-1 w-full rounded border bg-background px-2 py-1 text-foreground" />
          </label>
          <Button type="submit" variant="outline" size="sm">{m.draft_terms_set()}</Button>
        </div>
        {feedback && <p role="alert" className="text-destructive">{errors[feedback.status]()}</p>}
      </Form>
      <div className="text-muted-foreground">
        <p>{m.draft_terms_max({ max: AUTHOR_TERMS_MAX })}</p>
        <p>{m.draft_terms_keep()}</p>
        <p>{m.draft_terms_public()}</p>
      </div>
    </div>
  </details>;
}
