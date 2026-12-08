import { lazy, Suspense, useEffect, useState } from "react";
import { Form, Link, useLocation } from "react-router";
import { TranslationWorkingNotice } from "./translation-working-notice";
import { LocalTime } from "./local-time";
import { ReadingLangMenu } from "./reading-lang-menu";
import { Button, buttonVariants } from "./ui/button";
import type { Lang } from "~/lib/languages";
import { localizedLanguageLabel } from "~/lib/language-label";
import { m } from "~/paraglide/messages.js";
import { getLocale } from "~/paraglide/runtime.js";

export const DraftTranslationWait = lazy(() => import("./draft-translation-wait"));

export function draftTranslationSearch(search: string, lang: Lang, extra?: [string, string]) {
  const query = new URLSearchParams(search);
  for (const key of ["orig", "tr", "old", "earlier", "beforeReport", "translationAction"]) query.delete(key);
  query.set("translation", lang);
  if (extra) query.set(...extra);
  return `?${query}`;
}

export type DraftTranslationRequestFeedback = {
  status: "budget" | "limited" | "invalid_body";
  resetAt?: string;
};

export function DraftTranslationMenu({ langs, selected }: { langs: Lang[]; selected?: Lang }) {
  const { search } = useLocation();
  const current = selected ?? langs[0];
  if (!current) return null;
  const label = selected ? m.draft_translation_check_selected({ language: localizedLanguageLabel(selected, getLocale()) }) : m.draft_translation_check();
  return <ReadingLangMenu choice={{ current, usual: current, enabled: langs }} text={label} label={label} markCurrent={!!selected} align="start" plain className="inline-block align-baseline"
    searchForLanguage={lang => draftTranslationSearch(search, lang)} />;
}

export function DraftTranslationControls({ preview, feedback }: {
  preview: { lang: Lang; state: "pending" | "current" | "budget" | "failed" | "older" | "missing"; canCarry: boolean; earlier: boolean; hasOlder: boolean; resetAt?: string };
  feedback?: DraftTranslationRequestFeedback;
}) {
  const { pathname, search } = useLocation();
  const current = preview.lang;
  const target = localizedLanguageLabel(current, getLocale());
  const statusUrl = `${pathname}/translation${draftTranslationSearch("", current)}`;
  const here = (extra?: [string, string]) => `${pathname}${draftTranslationSearch(search, current, extra)}`;
  const state = preview.state;
  const resetAt = preview.resetAt ?? (feedback?.status === "limited" ? feedback.resetAt : undefined);
  const [elapsedReset, setElapsedReset] = useState<string>();
  const limited = !!resetAt && resetAt !== elapsedReset;
  useEffect(() => {
    if (!resetAt) return;
    const timer = setTimeout(() => setElapsedReset(resetAt), Math.max(0, Date.parse(resetAt) - Date.now()));
    return () => clearTimeout(timer);
  }, [resetAt]);
  return <div className="space-y-2 ui-help">
    <div role="status" className={state === "pending" ? "rounded border border-notice-border bg-notice-soft px-3 py-2 text-notice-foreground" : "text-muted-foreground"}>
      {state === "pending" && <><TranslationWorkingNotice target={current} /><p>{m.translation_article_long()}</p></>}
      {state === "current" && preview.canCarry && m.draft_translation_publish_notice({ language: target })}
      {preview.hasOlder && state !== "pending" && m.draft_translation_old({ language: target })}
      {state === "missing" && m.draft_translation_missing({ language: target })}
      {state === "failed" && <p>{m.translation_unavailable()}</p>}
      {(state === "budget" || feedback?.status === "budget") && <p>{m.draft_translation_budget()}</p>}
      {limited && <p><LocalTime iso={resetAt} style="stamp" formatLabel={time => m.draft_translation_limit({ time })} /></p>}
      {feedback?.status === "invalid_body" && <p>{m.translation_unavailable()}</p>}
    </div>
    {state === "pending" && <>
      <Suspense><DraftTranslationWait statusUrl={statusUrl} /></Suspense>
      <Link reloadDocument to={here()} className={buttonVariants({ variant: "outline", size: "sm" })}>{m.draft_translation_refresh()}</Link>
    </>}
    {state !== "current" && state !== "pending" && (!limited || preview.hasOlder) && <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      {!limited && <Form method="post" action={here(["translationAction", "request"])} preventScrollReset>
        <Button type="submit" variant="outline" size="sm">{state === "failed" || state === "budget" ? m.draft_translation_retry()
          : preview.hasOlder ? m.draft_translation_again() : m.draft_translation_request()}</Button>
      </Form>}
      {preview.hasOlder && <Link reloadDocument to={preview.earlier ? here() : here(["earlier", "1"])} className="link-ui underline">
        {preview.earlier ? m.show_original() : m.draft_translation_show_earlier()}
      </Link>}
    </div>}
    {(state === "missing" || state === "older") && <p className="text-muted-foreground">{m.draft_translation_sent()} <Link to="/ai-use" className="link-ui underline">{m.ai_use_title()}</Link></p>}
  </div>;
}
