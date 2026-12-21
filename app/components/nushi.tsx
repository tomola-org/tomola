import { TranslationLabel } from "./translation-label";
import { ReportReasonSelect } from "./report-reason-select";
import { reasonLabel } from "./reason-label";
import { Button } from "./ui/button";
import type { readNushiAnswer } from "~/lib/nushi.server";
import { m } from "~/paraglide/messages.js";
import { getLocale } from "~/paraglide/runtime.js";
import { NushiPending } from "./nushi-pending";
import { NushiSources, nushiSourceLabel, NUSHI_READINGS_FOLD_CHARS } from "./nushi-sources";

export type NushiAnswerView = NonNullable<Awaited<ReturnType<typeof readNushiAnswer>>>;
export function NushiAnswer({ answer: value, hide = false, member = false, back, refresh = false }: { answer: NushiAnswerView; hide?: boolean; member?: boolean; back?: string; refresh?: boolean }) {
  back ??= `/nushi/${value.id}`;
  const refreshForm = refresh && <form method="post" action="/nushi/action" data-nushi-refresh>
    <input type="hidden" name="intent" value="refresh" /><input type="hidden" name="answerId" value={value.id} /><input type="hidden" name="returnTo" value={`/t/${value.threadId}`} />
    <Button type="submit" variant="outline">{m.nushi_refresh()}</Button>
  </form>;
  if (value.hidden || hide) return <div id={`nushi-${value.id}`} data-nushi-hidden className="rounded border p-3 ui-help text-muted-foreground">
    {value.hidden && value.reason === "source_changed" ? m.nushi_source_unavailable() : value.hidden && value.reason === "superseded" ? m.nushi_superseded() : m.nushi_hidden()}
    {value.hidden && value.supersededById && <a className="ms-2 underline" href={`/nushi/${value.supersededById}`}>{m.notification_open()}</a>}
    {refreshForm}
    {hide && <a className="ms-2 underline" href={`/nushi/${value.id}`}>{m.notification_open()}</a>}
  </div>;
  const sources = value.answer.citations.map(citation => {
    const label = value.labels.find(source => source.id === Number(/^e-(\d+)-/.exec(citation.sourceId)?.[1]));
    return { author: citation.sourceId.startsWith("vm-") ? m.village_material_owner_label() : citation.author, date: label?.date.slice(0, 10) ?? "", href: citation.original.href, left: label?.left, quote: <>
      {label?.left && <p className="ui-meta">{m.nushi_left()}</p>}
      <blockquote className="border-s ps-3" lang={citation.original.lang}><a className="underline" href={citation.original.href}>{citation.original.quote}</a></blockquote>
      {citation.translation && <blockquote className="border-s ps-3" lang={citation.translation.lang}><a className="underline" href={citation.translation.href}>{citation.translation.quote}</a></blockquote>}
    </> };
  });
  const content = <>
    {value.answer.status === "not_confirmed" && <p>{m.nushi_not_found()}{value.answer.askPerson !== false && <> {m.nushi_ask_person()}</>}</p>}
    {value.answer.readings.map((reading, index) => <p key={index} data-nushi-reading-kind={reading.kind ?? "source"} lang={value.lang === "other" ? value.langCode ?? undefined : value.lang}>
      {reading.kind === "view" && <span lang={getLocale()} className="ui-meta text-muted-foreground me-1.5">{m.nushi_view_label()}</span>}
      {reading.text} {reading.citations.map(number => <a key={number} data-nushi-reference aria-label={`[${number}] ${nushiSourceLabel(sources[number - 1])}`} className="ui-meta underline" href={sources[number - 1].href}>[{number}]</a>)}</p>)}
  </>;
  const long = value.answer.readings.reduce((n, reading) => n + reading.text.length, 0) > NUSHI_READINGS_FOLD_CHARS;
  const excerpt = value.answer.readings.find(reading => reading.kind !== "view") ?? value.answer.readings[0];
  return <article id={`nushi-${value.id}`} data-nushi-answer className="min-w-0 space-y-3 rounded border bg-muted/30 p-3 [overflow-wrap:anywhere]">
    <header className="space-y-1">
      <p><a href="/ai-use#nushi" className="font-semibold underline">{m.nushi_name()}</a> · {m.nushi_answer_label({ handle: value.caller ?? "?" })} · <a className="ui-meta underline" href={`/nushi/${value.id}`}><time dateTime={value.date}>{value.date.slice(0, 10)}</time></a></p>
      {value.voiceHref && <p className="ui-meta"><a data-nushi-voice-link href={value.voiceHref} className="underline">{m.nushi_voice_owner_label()}</a></p>}
      {value.personal && <p className="ui-help text-muted-foreground">{m.nushi_personal_notice()}</p>}
      {value.translated && <p className="ui-meta"><TranslationLabel kind="primary" engine={value.translationEngine} model={value.translationModel} /> <a className="underline" href={`/nushi/${value.id}?lang=${value.originalLang}`}>{m.show_original()}</a></p>}
    </header>
    {value.sourcesChanged && <p data-nushi-stale className="ui-help text-muted-foreground">{m.nushi_sources_edited()}</p>}
    {refreshForm}
    {long ? <><p data-nushi-excerpt>{excerpt?.text.slice(0, 180)}…</p><details data-nushi-readings className="space-y-3"><summary className="cursor-pointer underline">{m.nushi_more()}</summary>{content}</details></> : <div className="space-y-3">{content}</div>}
    <NushiSources sources={sources} />
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-2 ui-meta">
      <p data-nushi-scope className="text-muted-foreground">{m.nushi_answer_scope({ count: value.scope.posts, from: value.scope.from?.slice(0, 10) ?? "—", to: value.scope.to?.slice(0, 10) ?? "—" })}{value.scope.truncated && <> · <span data-nushi-truncated>{m.nushi_truncated()}</span></>}</p>
      <details data-nushi-about className="min-w-0 max-w-full open:basis-full">
        <summary className="cursor-pointer underline">{m.nushi_answer_about()}</summary>
        <div className="space-y-2 pt-2">
          <p><a href="/ai-use#nushi" className="underline">{value.model} · {value.promptVersion}</a> · <a href="/principles#s6" className="underline">{m.ai_use_objections_link()}</a></p>
          <p><a href={`/search?village=${encodeURIComponent(value.villageSlug ?? value.villageId)}`} className="underline">{m.nushi_search()}</a></p>
          {member && <NushiErrorReport answerId={value.id} back={back} />}
        </div>
      </details>
    </div>
    {member && <div data-nushi-actions className="flex flex-wrap items-start gap-3 ui-meta">
      <a href={`/t/${value.threadId}?nushi_reply=${value.id}#reply`} className="underline">{m.reply_to_button()}</a>
      <NushiReport answerId={value.id} back={back} />
    </div>}
  </article>;
}

function NushiReport({ answerId, back }: { answerId: number; back: string }) {
  return <details className="min-w-0 max-w-full open:basis-full"><summary className="cursor-pointer underline">{m.flag_summary()}</summary><form method="post" action="/nushi/action" className="space-y-2">
    <input type="hidden" name="intent" value="report" /><input type="hidden" name="answerId" value={answerId} /><input type="hidden" name="kind" value="moderation" /><input type="hidden" name="returnTo" value={back} />
    <ReportReasonSelect appearance="native" />
    <textarea name="note" maxLength={1000} aria-label={m.field_body()} className="w-full rounded border p-2" />
    <Button type="submit" variant="outline">{m.flag_summary()}</Button>
  </form></details>;
}

function NushiErrorReport({ answerId, back }: { answerId: number; back: string }) {
  return <details className="min-w-0 max-w-full open:basis-full"><summary className="cursor-pointer underline">{m.nushi_report_error()}</summary><form method="post" action="/nushi/action" className="space-y-2">
    <input type="hidden" name="intent" value="report" /><input type="hidden" name="answerId" value={answerId} /><input type="hidden" name="kind" value="error" /><input type="hidden" name="returnTo" value={back} />
    <select name="reason" aria-label={m.nushi_report_error()} className="w-full max-w-full rounded border p-1">
      <option value="missing_disagreement">{m.nushi_error_missing_disagreement()}</option>
      <option value="wrong_post">{m.nushi_error_wrong_post()}</option>
      <option value="lost_context">{m.nushi_error_lost_context()}</option>
      <option value="view_misattributed">{m.nushi_error_view_misattributed()}</option>
      <option value="unsupported_fact">{m.nushi_error_unsupported_fact()}</option>
      <option value="translation_changed_meaning">{m.nushi_error_translation_changed_meaning()}</option>
      <option value="other">{reasonLabel("other")}</option>
    </select>
    <textarea name="note" maxLength={1000} aria-label={m.field_body()} className="w-full rounded border p-2" />
    <label className="block"><input type="checkbox" name="consent" value="1" required /> {m.nushi_report_consent()}</label><Button type="submit" variant="outline">{m.nushi_report_error()}</Button>
  </form></details>;
}

export function NushiCallStatus({ state, failure }: { state: string; failure: string | null }) {
  const pending = ["pending", "processing"].includes(state);
  const reason = failure === "unverified" ? m.nushi_failure_unverified() : failure === "limit" ? m.nushi_failure_limit() : failure === "budget" ? m.nushi_failure_budget() : failure === "expired" ? m.nushi_failure_expired() : failure === "private" ? m.nushi_failure_private() : "";
  return <p role="status" data-nushi-status className="ui-help text-muted-foreground">{pending ? <NushiPending /> : `${m.nushi_failed()} ${reason}`}</p>;
}
