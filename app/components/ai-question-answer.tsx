import type { AiQuestionContent } from "~/lib/ai-questions";
import type { AiQuestionLabels } from "~/lib/ai-question-labels.server";

export function AiQuestionAnswerView({ content, labels, idPrefix = "ai-source" }: { content: AiQuestionContent; labels: AiQuestionLabels; idPrefix?: string }) {
  const { answer, scope } = content;
  const citations = answer.citations.map((citation, index) => ({
    citation, number: index + 1,
    kind: citation.sourceId.startsWith("vm-") ? labels.villageMaterials
      : citation.kind === "material" ? labels.materials : citation.kind === "reply" ? labels.replies : labels.posts,
  }));
  return <div className="space-y-3 break-words [overflow-wrap:anywhere]" data-ai-question-answer="">
    {answer.status === "not_confirmed" ? <p>{labels.notConfirmed}{answer.askPerson && <> {labels.askPerson}</>}</p> :
      <section className="space-y-2">
        <h2 className="text-lg font-semibold">{labels.reading}</h2>
        {answer.readings.map((reading, index) => <p key={index} data-nushi-reading-kind={reading.kind ?? "source"} className="whitespace-pre-wrap" lang={content.language}>
          {reading.kind === "view" && <span className="ui-meta text-muted-foreground me-1.5">{labels.view}</span>}
          {reading.text}{" "}{reading.citations.map(number => <a className="ui-meta underline" href={answer.citations[number - 1]?.original.href} key={number}>[{number}]</a>)}
        </p>)}
      </section>}
    {!!answer.questions?.length && <ul className="list-disc ps-5" lang={content.language}>{answer.questions.map((question, index) => <li key={index}>{question}</li>)}</ul>}
    {!!citations.length && <>
      <ul data-ai-question-sources className="ui-meta space-y-1">
        {citations.map(({ citation, number, kind }) => <li key={number}>
          <a className="underline" href={citation.original.href}>[{number}] {citation.author}</a> · {kind}
        </li>)}
      </ul>
      {citations.some(({ citation }) => citation.translation?.stale) && <p className="ui-help">{labels.stale}</p>}
      <details data-ai-question-quotes className="space-y-3">
        <summary className="cursor-pointer underline">{labels.quotes}</summary>
        {citations.map(({ citation, number, kind }) => <article key={number} id={`${idPrefix}-${number}`} className="space-y-2 rounded-lg border p-3">
          <p className="ui-meta">[{number}] {citation.author} · {kind}</p>
          <div className={citation.translation ? "grid gap-3 sm:grid-cols-2" : "space-y-3"}>
            <div className="min-w-0 space-y-1">
              <a className="ui-meta underline" href={citation.original.href}>{labels.original}</a>
              <blockquote lang={citation.original.lang} className="whitespace-pre-wrap border-s-2 ps-3">{citation.original.quote}</blockquote>
            </div>
            {citation.translation && <div className="min-w-0 space-y-1">
              <a className="ui-meta underline" href={citation.translation.href}>{citation.translation.generated ? labels.generatedTranslation : labels.translation}</a>
              <blockquote lang={citation.translation.lang} className="whitespace-pre-wrap border-s-2 ps-3">{citation.translation.quote}</blockquote>
              {citation.translation.stale && <p className="ui-help text-muted-foreground">{labels.stale}</p>}
            </div>}
          </div>
        </article>)}
      </details>
    </>}
    <p className="ui-meta text-muted-foreground">{labels.scope.replace("{replies}", String(scope.replies))}</p>
    {scope.truncated && <p className="ui-help">{labels.truncated}</p>}
  </div>;
}
