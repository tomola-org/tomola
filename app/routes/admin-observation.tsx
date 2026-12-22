import type { ReactNode } from "react";
import { Link } from "react-router";
import { aiLabel } from "~/components/ai-label";
import { AreaLabel, AreaTable, Counts, OperatorTable, areaName, int, percent } from "~/components/operator-metrics";
import { Breakdown } from "~/components/stats-figures";
import { AI_ASSISTANCE } from "~/lib/ai-assistance";
import { requireOperator } from "~/lib/auth/session.server";
import { LANG_LABELS, type Area } from "~/lib/languages";
import { currentEmbeddingModel, divergenceDetectionEnabled } from "~/lib/llm/config.server";
import { currentDivergenceSampleRate } from "~/lib/llm/divergence-sample.server";
import { CONFORMITY_DECLINES, MIN_DIVERSITY_ENTRIES } from "~/lib/observation";
import { getObservation } from "~/lib/observation.server";
import { m } from "~/paraglide/messages.js";
import type { Route } from "./+types/admin-observation";

export function meta({}: Route.MetaArgs) {
  return [{ title: m.observation_title() }];
}

export async function loader({ request }: Route.LoaderArgs) {
  const { db } = await requireOperator(request);
  const observation = await getObservation(db, { model: currentEmbeddingModel() });
  return {
    model: observation.model,
    divergenceEnabled: divergenceDetectionEnabled(),
    divergenceSampleRate: currentDivergenceSampleRate(),
    divergence: observation.divergence,
    diversity: observation.diversity,
    conformity: observation.conformity,
    aiByArea: observation.aiByArea,
    aiAssistance: observation.aiAssistance.map(({ area, month, total, counts, unstated, declaredShare }) =>
      ({ area, month, total, unstated, declaredShare, declared: total - counts.none })),
  };
}

const distance = (x: number) => x.toFixed(3);

function ObservationSection({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return <section aria-labelledby={id}>
    <h2 id={id} className="heading-2 heading-section">{title}</h2>
    <div className="space-y-3">{children}</div>
  </section>;
}

function MonthTable<T extends { area: Area; month: string }>({ caption, points, cell }: {
  caption: string; points: T[]; cell: (p: T) => string;
}) {
  const months = [...new Set(points.map(p => p.month))].sort();
  const areas = [...new Set(points.map(p => p.area))];
  const at = new Map(points.map(p => [`${p.area}|${p.month}`, p]));
  return <OperatorTable caption={caption}
    headers={[m.observation_month(), ...areas.map(area => <AreaLabel key={area} area={area} />)]}
    rows={months.map(month => [month, ...areas.map(area => {
      const point = at.get(`${area}|${month}`);
      return point ? cell(point) : "—";
    })])} />;
}

function Divergences({ data }: { data: Route.ComponentProps["loaderData"] }) {
  const { divergenceEnabled, divergenceSampleRate, divergence } = data;
  const compared = divergence.reduce((n, d) => n + d.measured, 0);
  const eligible = divergence.reduce((n, d) => n + d.eligible, 0);
  const records = divergence.reduce((n, d) => n + d.records, 0);
  const high = divergence.reduce((n, d) => n + d.severity.high, 0);
  const running = divergenceEnabled && divergenceSampleRate > 0;
  return <ObservationSection id="divergence" title={m.observation_div_title()}>
    <p role={divergenceEnabled ? "status" : undefined}
      className={running ? "ui-help" : "rounded border border-notice-border bg-notice-soft p-2 ui-help"}>
      {!divergenceEnabled ? m.observation_div_stopped() : running
        ? m.observation_div_running({ rate: percent(divergenceSampleRate) }) : m.observation_div_no_sample()}
    </p>
    <Counts items={[
      [m.observation_col_measured(), `${int(compared)} / ${int(eligible)}`],
      [m.observation_col_records(), int(records)],
      [m.observation_col_high(), int(high)],
    ]} />
    <Breakdown id="divergence">
      {divergence.length === 0 ? <p>{m.observation_empty()}</p> :
        <OperatorTable caption={m.observation_div_title()}
          headers={[m.observation_col_pair(), m.observation_col_measured(), m.observation_col_records(), m.observation_col_tone(),
            m.observation_col_low(), m.observation_col_medium(), m.observation_col_high(), m.observation_col_same_measured(), m.observation_col_same_records()]}
          rows={divergence.map(d => [
            <span key={`${d.from}-${d.to}`}><span lang={d.from}>{LANG_LABELS[d.from]}</span> → <span lang={d.to}>{LANG_LABELS[d.to]}</span></span>,
            `${int(d.measured)} / ${int(d.eligible)}`, int(d.records), int(d.tone), int(d.severity.low), int(d.severity.medium),
            int(d.severity.high), int(d.sameVendor.measured), int(d.sameVendor.records),
          ])} />}
      <div className="space-y-2 ui-help text-muted-foreground">
        <p>{!divergenceEnabled ? m.observation_div_off() : running ? m.observation_div_rate() : m.observation_div_rate_zero()}</p>
        <p>{m.observation_div_help()}</p>
        <p>{m.observation_div_tone_guide()}</p>
      </div>
    </Breakdown>
  </ObservationSection>;
}

export default function AdminObservation({ loaderData }: Route.ComponentProps) {
  const { model, diversity, conformity, aiAssistance, aiByArea } = loaderData;
  return <main className="stats-page operator-stats min-w-0">
    <header className="space-y-2">
      <h1 className="heading-1">{m.observation_title()}</h1>
      <Link to="/admin/metrics" className="link-prose ui-help">{m.nav_metrics()}</Link>
    </header>
    <ObservationSection id="diversity" title={m.observation_diversity_title()}>
      <h3 className="heading-3">{m.observation_conformity_title()}</h3>
      {conformity.length === 0 ? <p>{m.observation_conformity_none()}</p> :
        <ul className="space-y-1">
          {conformity.map(w => <li key={w.area} role="alert" className="rounded bg-notice px-2 py-1 text-notice-foreground">
            {m.observation_conformity_warning({ area: areaName(w.area), from: w.months[0], values: w.values.map(distance).join(" → ") })}
          </li>)}
        </ul>}
      {model === null ? <p>{m.observation_diversity_no_model()}</p> : diversity.length === 0 ? <p>{m.observation_empty()}</p> :
        <MonthTable caption={m.observation_diversity_title()} points={diversity} cell={p => `${distance(p.meanDistance)} (${int(p.entries)})`} />}
      <Breakdown id="diversity">
        <p className="ui-help text-muted-foreground">{m.observation_conformity_help({ declines: CONFORMITY_DECLINES })}</p>
        <p className="ui-help text-muted-foreground">{m.observation_diversity_help({ min: MIN_DIVERSITY_ENTRIES, model: model ?? "—" })}</p>
      </Breakdown>
    </ObservationSection>
    <ObservationSection id="assistance" title={m.observation_ai_title()}>
      <h3 className="heading-3">{m.observation_ai_monthly()}</h3>
      {aiAssistance.length === 0 ? <p>{m.observation_empty()}</p> : <>
        <MonthTable caption={m.observation_ai_monthly()} points={aiAssistance} cell={p => p.declaredShare === null
          ? "—" : `${percent(p.declaredShare)} (${int(p.declared)} / ${int(p.total)})`} />
        <p className="ui-help text-muted-foreground">{m.observation_ai_unstated({ n: int(aiAssistance.reduce((n, p) => n + p.unstated, 0)) })}</p>
      </>}
      <h3 className="heading-3">{m.metrics_ai_title()}</h3>
      <AreaTable caption={m.metrics_ai_title()} rows={aiByArea} hasData={row => row.total > 0 || row.unstated > 0}
        headers={[...AI_ASSISTANCE.map(aiLabel), m.metrics_col_total(), m.metrics_ai_col_unstated()]}
        cells={row => [...AI_ASSISTANCE.map(level => row.total
          ? `${int(row.counts[level])} / ${int(row.total)} (${percent(row.counts[level] / row.total)})`
          : int(row.counts[level])), int(row.total), int(row.unstated)]} />
      <Breakdown id="assistance">
        <p className="ui-help text-muted-foreground">{m.observation_ai_help()}</p>
        <p className="ui-help text-muted-foreground">{m.metrics_ai_help()}</p>
      </Breakdown>
    </ObservationSection>
    <Divergences data={loaderData} />
    <section aria-labelledby="export">
      <h2 id="export" className="heading-2 heading-section">
        <a href="/admin/export" download className="link-prose">{m.observation_export()}</a>
      </h2>
      <p className="ui-help leading-relaxed text-muted-foreground">{m.observation_export_help()}</p>
    </section>
  </main>;
}
