import type { ReactNode } from "react";
import { formatWeekly, type StatsPreview, type StatsTrend } from "~/lib/public-stats-view";
import { m } from "~/paraglide/messages.js";
import "./stats-figures.css";

export function Value({ value, unmeasured = m.stats_unmeasured() }: { value: string; unmeasured?: string }) {
  const withheld = value === m.stats_small() || value === unmeasured;
  return <span className={withheld ? "stats-status ui-help text-muted-foreground" : "stats-value"}>{value}</span>;
}

export type FigureTable = { caption: string; headers: ReactNode[]; rows: ReactNode[][]; missingSpan?: number; compact?: boolean };

export function Figures({ table, showCaption, unmeasured = m.stats_unmeasured() }: {
  table: FigureTable; showCaption?: boolean; unmeasured?: string;
}) {
  const wide = table.headers.length > 3 && !table.compact;
  return <table className={wide ? "stats-table stats-wide" : "stats-table"}>
    <caption className={showCaption ? "heading-3" : "sr-only"}>{table.caption}</caption>
    <thead><tr>{table.headers.map((heading, i) => <th key={i} scope="col">{heading}</th>)}</tr></thead>
    <tbody>{table.rows.map(([label, ...values], index) => {
      const span = table.missingSpan ?? values.length;
      const missing = span > 1 && values.slice(-span).every(value => value === unmeasured);
      const cells = missing ? values.slice(0, -span) : values;
      return <tr key={index}>
        <th scope="row">{label}</th>
        {cells.map((value, i) => <td key={i}>
          {wide && <span className="stats-field" aria-hidden="true">{table.headers[i + 1]}</span>}
          <span>{value}</span>
        </td>)}
        {missing && <td colSpan={span} className="stats-missing">{unmeasured}</td>}
      </tr>;
    })}</tbody>
  </table>;
}

type TrendData = {
  unit: StatsTrend["unit"];
  formatCount?: (value: number) => string;
  points: Array<StatsTrend["points"][number] & { description?: string }>;
};

function Trend({ trend: { unit, points, formatCount = String }, currentWeek, label, unmeasured }: {
  trend: TrendData; currentWeek: string; label: string; unmeasured: string;
}) {
  const first = points[0], last = points.at(-1);
  if (!last || points.every(point => point.value === "unmeasured")) return null;
  const highest = Math.max(...points.map(p => typeof p.value === "number" ? p.value : 0));
  const ceiling = unit === "rate" ? 1 : highest;
  return <div className="stats-trend ui-meta">
    {highest > 0 &&
      <div className="stats-scale text-muted-foreground" aria-hidden="true"><span>{unit === "rate" ? "100%" : formatCount(ceiling)}</span><span>0</span></div>}
    <ol className="stats-bars" aria-labelledby={label}>
      {points.map(({ week, value, description }) => {
        const partial = week === currentWeek;
        const date = partial ? m.stats_partial({ week }) : week;
        const text = `${date} · ${description ?? (value === "unmeasured" ? unmeasured : formatWeekly(value, unit))}`;
        return <li key={week} title={text} className={partial ? "stats-partial" : undefined}>
          <span className="sr-only">{text}</span>
          {typeof value === "number" && value > 0
            ? <span aria-hidden="true" className="stats-bar" style={{ height: `${value / ceiling * 100}%` }} />
            : <span aria-hidden="true">{value === "small" ? "◇" : value === "unmeasured" ? "—" : "0"}</span>}
        </li>;
      })}
    </ol>
    <div className="stats-axis text-muted-foreground" aria-hidden="true">
      <span>{first.week.slice(5)}</span>
      {last !== first && <span>{last.week.slice(5)}</span>}
    </div>
  </div>;
}

export function Metric({ id, preview, currentWeek, unmeasured = m.stats_unmeasured() }: {
  id: string; preview: Omit<StatsPreview, "trend"> & { trend?: TrendData; detail?: string }; currentWeek: string; unmeasured?: string;
}) {
  return <div className="stats-metric">
    <div className="stats-caption">
      <h3 id={id} className="heading-3">{preview.title}</h3>
      <div className="stats-preview">
        {preview.period && <span className="ui-help text-muted-foreground">{preview.period}</span>}
        <Value value={preview.value} unmeasured={unmeasured} />
        {preview.detail && <span className="ui-help">{preview.detail}</span>}
      </div>
    </div>
    {preview.trend && <Trend trend={preview.trend} currentWeek={currentWeek} label={id} unmeasured={unmeasured} />}
  </div>;
}

export function Breakdown({ id, children }: { id: string; children: ReactNode }) {
  return <details className="stats-breakdown">
    <summary className="ui-help" aria-labelledby={`${id} ${id}-details`}>
      <span id={`${id}-details`}>{m.stats_breakdown()}</span>
    </summary>
    {children}
  </details>;
}
