import { Link } from "react-router";
import { DocumentHeader } from "~/components/document-header";
import { LocalTime } from "~/components/local-time";
import { getReader } from "~/lib/auth/session.server";
import { readingRobotsMeta } from "~/lib/public-reading";
import { readingHeaders } from "~/lib/public-reading.server";
import { readPublicStats } from "~/lib/public-stats.server";
import { formatWeekly, publicStatsView, type StatsPreview, type StatsSection, type StatsTrend } from "~/lib/public-stats-view";
import { m } from "~/paraglide/messages.js";
import { getLocale } from "~/paraglide/runtime.js";
import type { Route } from "./+types/stats";
import "./stats.css";

export function headers() { return readingHeaders(); }
export function meta({ matches }: Route.MetaArgs) {
  return [{ title: m.stats_title() }, ...readingRobotsMeta(matches),
    { tagName: "link" as const, rel: "alternate", type: "text/markdown", href: `/stats.md?lang=${getLocale()}` }];
}
export async function loader({ request }: Route.LoaderArgs) {
  const { db } = await getReader(request);
  return readPublicStats(db);
}

type StatsTable = StatsSection["tables"][number];

function Value({ value }: { value: string }) {
  const withheld = value === m.stats_small() || value === m.stats_unmeasured();
  return <span className={withheld ? "stats-status ui-help text-muted-foreground" : "stats-value"}>{value}</span>;
}

function Figures({ table, showCaption }: { table: StatsTable; showCaption: boolean }) {
  const unmeasured = m.stats_unmeasured();
  return <table className={table.headers.length > 3 ? "stats-table stats-wide" : "stats-table"}>
    <caption className={showCaption ? "heading-3" : "sr-only"}>{table.caption}</caption>
    <thead><tr>{table.headers.map((heading, i) => <th key={i} scope="col">{heading}</th>)}</tr></thead>
    <tbody>{table.rows.map(([label, ...values], index) => <tr key={index}>
      <th scope="row">{label}</th>
      {values.length > 1 && values.every(value => value === unmeasured)
        ? <td colSpan={values.length} className="stats-missing">{unmeasured}</td>
        : values.map((value, i) => <td key={i}>
          {table.headers.length > 3 && <span className="stats-field" aria-hidden="true">{table.headers[i + 1]}</span>}
          <span>{value}</span>
        </td>)}
    </tr>)}</tbody>
  </table>;
}

function Trend({ trend: { unit, points }, currentWeek, label }: {
  trend: StatsTrend; currentWeek: string; label: string;
}) {
  const first = points[0], last = points.at(-1);
  if (!last || points.every(point => point.value === "unmeasured")) return null;
  const highest = Math.max(...points.map(p => typeof p.value === "number" ? p.value : 0));
  const ceiling = unit === "rate" ? 1 : highest;
  return <div className="stats-trend ui-meta">
    {highest > 0 &&
      <div className="stats-scale text-muted-foreground" aria-hidden="true"><span>{unit === "rate" ? "100%" : ceiling}</span><span>0</span></div>}
    <ol className="stats-bars" aria-labelledby={label}>
      {points.map(({ week, value }) => {
        const partial = week === currentWeek;
        const date = partial ? m.stats_partial({ week }) : week;
        const text = `${date} · ${formatWeekly(value, unit)}`;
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

function Metric({ id, preview, currentWeek }: { id: string; preview: StatsPreview; currentWeek: string }) {
  return <div className="stats-metric">
    <div className="stats-caption">
      <h3 id={id} className="heading-3">{preview.title}</h3>
      <div className="stats-preview">
        {preview.period && <span className="ui-help text-muted-foreground">{preview.period}</span>}
        <Value value={preview.value} />
      </div>
    </div>
    {preview.trend && <Trend trend={preview.trend} currentWeek={currentWeek} label={id} />}
  </div>;
}

function Breakdown({ id, sections }: { id: string; sections: StatsSection[] }) {
  return <details className="stats-breakdown">
    <summary className="ui-help" aria-labelledby={`${id} ${id}-details`}>
      <span id={`${id}-details`}>{m.stats_breakdown()}</span>
    </summary>
    {sections.map(({ id, title, notes, tables, preview }) => <div key={id} className="space-y-3 pb-4">
      {id !== "reading" && <h3 id={preview ? undefined : `stats-${id}`} className="heading-3">{title}</h3>}
      {!tables.length && preview && <Value value={preview.value} />}
      {notes.map((note, index) => <p key={index} className="ui-help leading-relaxed text-muted-foreground">
        {typeof note === "string" ? note : <LocalTime iso={note.iso} formatLabel={note.label} />}
      </p>)}
      {tables.map((table, i) => <Figures key={i} table={table} showCaption={tables.length > 1} />)}
    </div>)}
  </details>;
}

export default function Stats({ loaderData }: Route.ComponentProps) {
  const { reading, groups } = publicStatsView(loaderData);
  const totals = reading.tables.find(table => table.highlights);
  const { currentWeek } = loaderData;
  return <>
    <DocumentHeader />
    <main className="stats-page mx-auto w-full min-w-0 max-w-4xl">
      <header className="space-y-2">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4">
          <h1 className="heading-1">{m.stats_title()}</h1>
          <Link to={`/stats.md?lang=${getLocale()}`} reloadDocument className="link-prose ui-help">{m.stats_markdown()}</Link>
        </div>
        <p>{m.stats_intro()}</p>
        <p className="ui-help text-muted-foreground"><LocalTime iso={loaderData.generatedAt} formatLabel={at => m.stats_updated({ at })} /></p>
        <p className="ui-help">{m.stats_period()}</p>
        <div className="stats-key ui-help">
          <span className="text-muted-foreground">◇ {m.stats_small()}</span>
          <span className="text-muted-foreground">— {m.stats_unmeasured()}</span>
          <details>
            <summary className="w-fit cursor-pointer py-1">{m.stats_guide()}</summary>
            <p className="leading-relaxed">{m.stats_privacy()}</p>
          </details>
        </div>
      </header>
      <section aria-labelledby="stats-reading">
        <h2 id="stats-reading" className="heading-2 heading-section">{reading.title}</h2>
        {totals && <div className="stats-totals">
          <h3 className="heading-3">{totals.caption}</h3>
          <dl className="stats-highlights">
            {totals.highlights?.map(item => <div key={item.label}>
              <dt className="ui-help">{item.label}</dt>
              <dd><Value value={item.value} /></dd>
            </div>)}
          </dl>
        </div>}
        {reading.preview && <Metric id="stats-weekly" preview={reading.preview} currentWeek={currentWeek} />}
        <Breakdown id="stats-reading" sections={[reading]} />
      </section>
      {groups.map(group => {
        const id = `stats-${group.id}`;
        return <section key={id} aria-labelledby={id}>
          <h2 id={id} className="heading-2 heading-section">{group.title}</h2>
          {group.sections.map(section => section.preview &&
            <Metric key={section.id} id={`stats-${section.id}`} preview={section.preview} currentWeek={currentWeek} />)}
          <Breakdown id={id} sections={group.sections} />
        </section>;
      })}
    </main>
  </>;
}
