import { Link } from "react-router";
import { DocumentHeader } from "~/components/document-header";
import { LocalTime } from "~/components/local-time";
import { getReader } from "~/lib/auth/session.server";
import { readingRobotsMeta } from "~/lib/public-reading";
import { readingHeaders } from "~/lib/public-reading.server";
import { readPublicStats } from "~/lib/public-stats.server";
import { publicStatsSections, type StatsSection } from "~/lib/public-stats-view";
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

function Figures({ table }: { table: StatsTable }) {
  const unmeasured = m.stats_unmeasured();
  return <table className={table.headers.length > 3 ? "stats-table stats-wide" : "stats-table"}>
    <caption className="sr-only">{table.caption}</caption>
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

function Metric({ title, id, preview, notes, tables, highlights }: Omit<StatsSection, "id"> & {
  id?: string; highlights?: StatsTable["highlights"];
}) {
  return <details className={highlights ? "stats-metric stats-totals" : "stats-metric"}>
    <summary>
      <h3 id={id} className="heading-3">{title}</h3>
      {preview && <span className="stats-preview">
        {preview.period && <span className="ui-help text-muted-foreground">{preview.period}</span>}
        <Value value={preview.value} />
      </span>}
      {highlights && <span className="stats-highlights">
        {highlights.map(item => <span key={item.label}>
          <span className="ui-help">{item.label}</span>
          <Value value={item.value} />
        </span>)}
      </span>}
    </summary>
    <div className="space-y-3 pb-4">
      {notes.map((note, index) => <p key={index} className="ui-help leading-relaxed text-muted-foreground">
        {typeof note === "string" ? note : <LocalTime iso={note.iso} formatLabel={note.label} />}
      </p>)}
      {tables.map((table, i) => <Figures key={i} table={table} />)}
    </div>
  </details>;
}

export default function Stats({ loaderData }: Route.ComponentProps) {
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
        <details className="ui-help">
          <summary className="w-fit cursor-pointer py-1">{m.stats_guide()}</summary>
          <p className="my-2">{m.stats_period()}</p>
          <p className="leading-relaxed">{m.stats_privacy()}</p>
        </details>
      </header>
      {publicStatsSections(loaderData).map(section => {
        const id = `stats-${section.id}`;
        if (section.id === "reading") return <section key={id} aria-labelledby={id}>
          <h2 id={id} className="heading-2 heading-section">{section.title}</h2>
          {section.tables.map(table => <Metric key={table.caption} title={table.caption} tables={[table]}
            notes={table.notes ?? []} preview={table.preview} highlights={table.highlights} />)}
        </section>;
        if (!section.notes.length && !section.tables.length) {
          return <h2 key={id} id={id} className="heading-2 heading-section">{section.title}</h2>;
        }
        return <Metric key={id} {...section} id={id} />;
      })}
    </main>
  </>;
}
