import type { ReactNode } from "react";
import { Breakdown, Figures, Metric, type FigureTable } from "~/components/stats-figures";
import { LANG_LABELS, type Area } from "~/lib/languages";
import { m } from "~/paraglide/messages.js";
import "./operator-metrics.css";

// Keep number formatting identical on the server and in the browser.
export const int = (n: number) => n.toLocaleString("en-US");
export const percent = (x: number) => `${(Math.round(x * 1000) / 10).toFixed(1)}%`;
export const areaName = (area: Area) => area === "other" ? m.area_other() : LANG_LABELS[area];
export function AreaLabel({ area }: { area: Area }) {
  return <span lang={area === "other" ? undefined : area}>{areaName(area)}</span>;
}

export function Counts({ items }: { items: [string, string][] }) {
  return <dl className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-6 gap-y-1">
    {items.map(([label, value]) => <div key={label} className="contents">
      <dt className="ui-help">{label}</dt>
      <dd className="text-end font-semibold">{value}</dd>
    </div>)}
  </dl>;
}

export function FoldedMetric({ title, children, testId }: { title: string; children: ReactNode; testId?: string }) {
  return <details className="stats-breakdown border-b" data-testid={testId}>
    <summary><h3 className="heading-3 inline text-foreground">{title}</h3></summary>
    <div className="space-y-3 pb-4">{children}</div>
  </details>;
}

export function OperatorTable(table: FigureTable) {
  if (!table.rows.length) return <p>{m.metrics_unobserved()}</p>;
  return <Figures table={table} unmeasured={m.metrics_unobserved()} />;
}

export function AreaTable<T extends { area: Area }>({ caption, headers, rows, hasData, cells }: {
  caption: string; headers: string[]; rows: T[]; hasData: (row: T) => boolean; cells: (row: T) => string[];
}) {
  const included = rows.filter(hasData);
  return <>
    <OperatorTable caption={caption} headers={[m.metrics_col_area(), ...headers]}
      rows={included.map(row => [<AreaLabel key={row.area} area={row.area} />, ...cells(row)])} />
    {included.length > 0 && included.length < rows.length &&
      <p className="ui-help text-muted-foreground">{m.metrics_omitted_areas()}</p>}
  </>;
}

type Point = { week: string; value: number | null; detail?: string };
type Rate = { numerator: number; denominator: number; people: number; rate?: number | null };
export const fraction = ({ numerator, denominator, people }: Omit<Rate, "rate">) =>
  m.metrics_cell({ numerator: int(numerator), denominator: int(denominator), people: int(people) });

export function WeeklyMetric({ id, title, unit, points, currentWeek, cohort = false }: {
  id: string; title: string; unit: "count" | "rate"; points: Point[]; currentWeek: string; cohort?: boolean;
}) {
  const latest = cohort ? points.filter(p => p.value !== null).at(-1) : points.find(p => p.week === currentWeek);
  const format = unit === "count" ? int : percent;
  const missing = m.metrics_unobserved();
  return <Metric id={id} currentWeek={currentWeek} unmeasured={missing} preview={{
    title, period: cohort ? latest && `${m.stats_cohort()} ${latest.week}` : m.stats_this_week(),
    value: latest?.value == null ? missing : format(latest.value),
    detail: latest?.detail,
    trend: { unit, points: points.map(({ week, value, detail }) => ({
      week, value: value ?? "unmeasured",
      description: value === null ? missing : [format(value), detail].filter(Boolean).join(" · "),
    })) },
  }} />;
}

export const rateHeaders = () => [m.metrics_col_numerator(), m.metrics_col_denominator(), m.metrics_col_rate(), m.metrics_col_people()];
export function rateCells(row: Rate) {
  return row.denominator && row.rate != null
    ? [int(row.numerator), int(row.denominator), percent(row.rate), int(row.people)]
    : Array<string>(4).fill(m.metrics_unobserved());
}

export function RateMetric({ id, title, help, rows, currentWeek, cohort, replies }: {
  id: string; title: string; help: string; rows: Array<Rate & { week: string; changes?: number }>;
  currentWeek: string; cohort?: boolean; replies?: boolean;
}) {
  const points = rows.map(row => row.denominator && row.rate != null
    ? { week: row.week, value: row.rate, detail: fraction(row) }
    : { week: row.week, value: null });
  const changes = rows.some(row => row.changes !== undefined);
  const headers = rateHeaders();
  if (replies) headers.splice(0, 2, m.metrics_col_cross(), m.metrics_col_topics());
  return <section aria-labelledby={id}>
    <WeeklyMetric id={id} title={title} currentWeek={currentWeek} unit="rate" points={points} cohort={cohort} />
    <Breakdown id={id}>
      <p className="ui-help text-muted-foreground">{help}</p>
      {(changes || points.some(point => point.value !== null)) &&
        <OperatorTable caption={title} missingSpan={headers.length}
          headers={[cohort ? m.metrics_col_cohort() : m.metrics_col_week(), ...(changes ? [m.metrics_col_changes()] : []), ...headers]}
          rows={rows.map(row => [row.week, ...(row.changes === undefined ? [] : [int(row.changes)]), ...rateCells(row)])} />}
    </Breakdown>
  </section>;
}
