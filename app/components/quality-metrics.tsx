import { FoldedMetric, OperatorTable, int } from "~/components/operator-metrics";
import { Breakdown } from "~/components/stats-figures";
import type { evaluationHistory } from "~/lib/eval/metrics.server";
import type { translationQualitySignals } from "~/lib/eval/signals.server";
import { m } from "~/paraglide/messages.js";

type History = Awaited<ReturnType<typeof evaluationHistory>>;
type Signals = Awaited<ReturnType<typeof translationQualitySignals>>;
const percent = (value: number | null) => value === null ? "—" : `${(value * 100).toFixed(1)}%`;
const categories: Record<string, () => string> = {
  rights: m.quality_category_rights, negation: m.quality_category_negation, hedging: m.quality_category_hedging, attribution: m.quality_category_attribution,
  stance: m.quality_category_stance, terminology: m.quality_category_terminology, culture: m.quality_category_culture, symbols: m.quality_category_symbols, "short-reply": m.quality_category_short_reply,
};

function EvalTable({ cells, category = false, configurationChanged }: {
  cells: History[number]["pairs"]; category?: boolean; configurationChanged: boolean;
}) {
  const label = category ? m.quality_eval_category() : m.quality_eval_pair();
  return <OperatorTable caption={label}
    headers={[label, m.quality_eval_preserved(), m.metrics_col_rate(), m.quality_eval_severe(), m.quality_eval_delta()]}
    rows={cells.map(c => [
      category ? categories[c.label]?.() ?? c.label : c.label,
      `${int(c.preserved)} / ${int(c.total)}`, percent(c.rate), int(c.severe),
      c.delta === null ? "—" : <span key={c.label}>
        {`${c.delta >= 0 ? "+" : ""}${(c.delta * 100).toFixed(1)} / ${c.severeDelta! >= 0 ? "+" : ""}${c.severeDelta}`}
        {configurationChanged && <span className="mt-1 block text-xs text-muted-foreground">{m.quality_eval_config_changed()}</span>}
      </span>,
    ])} />;
}

function runLabel(run: History[number]) {
  const status = run.status === "completed" ? m.quality_eval_completed() : run.status === "failed" ? m.quality_eval_failed() : m.quality_eval_running();
  const at = run.startedAt.slice(0, 16).replace("T", " ") + " UTC";
  return `${m.quality_eval_run({ id: run.id.slice(0, 8), at })} · ${status}`;
}

const ratio = (n: number, total: number, rate: number | null) => `${int(n)} / ${int(total)} (${percent(rate)})`;

export function QualityMetrics({ history, signals }: { history: History; signals: Signals }) {
  return <>
    <section aria-labelledby="quality-eval-title" className="mt-4 space-y-2" data-testid="quality-evaluations">
      <h3 id="quality-eval-title" className="heading-3">{m.quality_eval_title()}</h3>
      <p>{history.length ? runLabel(history[0]) : m.quality_eval_empty()}</p>
      <Breakdown id="quality-eval-title">
        <p className="ui-help text-muted-foreground">{m.quality_eval_help()}</p>
        {history.map((run, index) => <details key={run.id} open={index === 0} className="mt-3 space-y-3 rounded border p-3">
          <summary className="cursor-pointer">{runLabel(run)}</summary>
          {run.fake && <p className="font-medium">{m.quality_eval_fake()}</p>}
          {run.sameProvider && <p className="font-medium">{m.quality_eval_same_provider()}</p>}
          <p className="break-words text-sm text-muted-foreground">{m.quality_eval_config({ translator: `${run.translator.provider} / ${run.translator.model} / ${run.translator.thinking} / ${run.translator.promptVersion}`, judge: `${run.judge.provider} / ${run.judge.model} / ${run.judge.thinking} / ${run.judge.promptVersion}`, version: run.setVersion, glossary: run.glossaryVersion ?? "—", calls: run.calls, cost: run.costUsd.toFixed(6) })}</p>
          <EvalTable cells={run.pairs} configurationChanged={run.configurationChanged} /><EvalTable cells={run.categories} category configurationChanged={run.configurationChanged} />
        </details>)}
      </Breakdown>
    </section>
    <FoldedMetric title={m.quality_signals_title()} testId="quality-signals">
      <p className="ui-help text-muted-foreground">{m.quality_signals_help({ since: signals.since.slice(0, 10) })}</p>
      <OperatorTable caption={m.quality_signals_title()}
        headers={[m.quality_signals_scope(), m.quality_eval_pair(), m.quality_generated(), m.quality_reports(), m.quality_corrected(), m.quality_median_days()]}
        rows={signals.translations.map(c => [
          c.scope === "post" ? m.quality_scope_post() : m.quality_scope_chat(), `${c.from} → ${c.to}`, int(c.generated),
          ratio(c.reports, c.generated, c.reportRate), ratio(c.corrected, c.reports, c.correctionRate),
          c.medianDays === null ? "—" : c.medianDays.toFixed(1),
        ])} />
    </FoldedMetric>
    <FoldedMetric title={m.quality_drafts_title()} testId="quality-draft-edits">
      <p className="ui-help text-muted-foreground">{m.quality_drafts_help()}</p>
      <OperatorTable caption={m.quality_drafts_title()}
        headers={[m.quality_drafts_source(), m.quality_drafts_changed(), m.quality_drafts_chars(), m.quality_drafts_span()]}
        rows={signals.drafts.map(d => [
          d.source.toUpperCase(), ratio(d.changed, d.published, d.published ? d.changed / d.published : null),
          `${int(d.beforeChars)} → ${int(d.afterChars)}`, ratio(d.changedChars, d.comparisonChars, d.spanRate),
        ])} />
    </FoldedMetric>
  </>;
}
