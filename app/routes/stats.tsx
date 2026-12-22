import { Link } from "react-router";
import { DocumentHeader } from "~/components/document-header";
import { LocalTime } from "~/components/local-time";
import { Breakdown, Figures, Metric, Value } from "~/components/stats-figures";
import { getReader } from "~/lib/auth/session.server";
import { readingRobotsMeta } from "~/lib/public-reading";
import { readingHeaders } from "~/lib/public-reading.server";
import { readPublicStats } from "~/lib/public-stats.server";
import { publicStatsView, type StatsSection } from "~/lib/public-stats-view";
import { m } from "~/paraglide/messages.js";
import { getLocale } from "~/paraglide/runtime.js";
import type { Route } from "./+types/stats";

export function headers() { return readingHeaders(); }
export function meta({ matches }: Route.MetaArgs) {
  return [{ title: m.stats_title() }, ...readingRobotsMeta(matches),
    { tagName: "link" as const, rel: "alternate", type: "text/markdown", href: `/stats.md?lang=${getLocale()}` }];
}
export async function loader({ request }: Route.LoaderArgs) {
  const { db } = await getReader(request);
  return readPublicStats(db);
}

function PublicBreakdown({ id, sections }: { id: string; sections: StatsSection[] }) {
  return <Breakdown id={id}>
    {sections.map(({ id, title, notes, tables, preview }) => <div key={id} className="space-y-3 pb-4">
      {id !== "reading" && <h3 id={preview ? undefined : `stats-${id}`} className="heading-3">{title}</h3>}
      {!tables.length && preview && <Value value={preview.value} />}
      {notes.map((note, index) => <p key={index} className="ui-help leading-relaxed text-muted-foreground">
        {typeof note === "string" ? note : <LocalTime iso={note.iso} formatLabel={note.label} />}
      </p>)}
      {tables.map((table, i) => <Figures key={i} table={table} showCaption={tables.length > 1} />)}
    </div>)}
  </Breakdown>;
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
        <PublicBreakdown id="stats-reading" sections={[reading]} />
      </section>
      {groups.map(group => {
        const id = `stats-${group.id}`;
        return <section key={id} aria-labelledby={id}>
          <h2 id={id} className="heading-2 heading-section">{group.title}</h2>
          {group.sections.map(section => section.preview &&
            <Metric key={section.id} id={`stats-${section.id}`} preview={section.preview} currentWeek={currentWeek} />)}
          <PublicBreakdown id={id} sections={group.sections} />
        </section>;
      })}
    </main>
  </>;
}
