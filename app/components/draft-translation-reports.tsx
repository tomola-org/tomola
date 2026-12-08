import { Suspense } from "react";
import { Form, Link, useLocation } from "react-router";
import { DraftTranslationWait, draftTranslationSearch } from "./draft-translation-controls";
import { TranslationReportForm } from "./translation-report-form";
import { Button } from "./ui/button";
import type { Lang } from "~/lib/languages";
import { m } from "~/paraglide/messages.js";

export function DraftTranslationReports({ id, lang, hasTitle, showForm, target, canCarry, reports, retrying, hasPrevious, beforeReport }: {
  id: number; lang: Lang; hasTitle: boolean; showForm: boolean; canCarry: boolean; retrying: boolean; hasPrevious: boolean; beforeReport: boolean;
  target: { sourceHash: string; termsHash: string; generation: number };
  reports: { id: number; lang: string; field: "title" | "body"; excerpt: string; note: string; state: string; failed: boolean }[];
}) {
  const { pathname, search } = useLocation();
  const here = (extra?: [string, string]) => `${pathname}${draftTranslationSearch(search, lang, extra)}#draft-translation-reports`;
  const action = here(["translationAction", "report"]);
  const context = <>
    <input type="hidden" name="sourceHash" value={target.sourceHash} />
    <input type="hidden" name="termsHash" value={target.termsHash} />
    <input type="hidden" name="generation" value={target.generation} />
  </>;
  return <div id="draft-translation-reports" className="flex flex-wrap items-baseline gap-x-3 gap-y-2 ui-help">
    {retrying && <div className="basis-full">
      <p role="status">{m.draft_report_retrying()}</p>
      <Link reloadDocument to={here()} className="link-ui underline">{m.draft_translation_refresh()}</Link>
      <Suspense><DraftTranslationWait statusUrl={`${pathname}/translation?translation=${lang}`} /></Suspense>
    </div>}
    {!retrying && hasPrevious && <div className="basis-full space-y-1">
      {!beforeReport && <p role="status">{m.report_notice_retried()}</p>}
      <Link reloadDocument to={beforeReport ? here() : here(["beforeReport", "1"])} className="link-ui underline">
        {beforeReport ? m.show_translation() : m.draft_report_show_previous()}
      </Link>
    </div>}
    {showForm && <TranslationReportForm entryId={id} lang={lang} kind="topic" hasTitle={hasTitle} reports={reports} actionUrl={action} contextFields={context} />}
    {showForm && reports.filter(report => report.state === "open").map(report => <div key={report.id} className="basis-full space-y-1">
      {report.failed && <p role="status">{m.draft_report_unchanged()}</p>}
      {canCarry && <p>{m.draft_report_carry()}</p>}
      <Form method="post" action={action} preventScrollReset>
        {context}
        <input type="hidden" name="intent" value="withdraw" />
        <input type="hidden" name="field" value={report.field} />
        <input type="hidden" name="reportId" value={report.id} />
        <Button type="submit" variant="outline" size="xs">{!hasTitle ? m.draft_report_withdraw()
          : report.field === "title" ? m.draft_report_withdraw_title() : m.draft_report_withdraw_body()}</Button>
      </Form>
    </div>)}
  </div>;
}
