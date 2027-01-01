import { ArticleReadingMetrics, ReadingMetrics } from "~/components/reading-metrics";
import { recentMotionDelivery } from "~/lib/motion-delivery.server";
import { readingSourceLabels } from "~/lib/reading-stats-view";
import { topArticleReadings, weeklyReadings } from "~/lib/reading-counts.server";
import { Breakdown } from "~/components/stats-figures";
import {
  AreaLabel, AreaTable, Counts, FoldedMetric, OperatorTable, RateMetric, WeeklyMetric,
  fraction, int, rateCells, rateHeaders,
} from "~/components/operator-metrics";
import { QualityMetrics } from "~/components/quality-metrics";
import { evaluationHistory } from "~/lib/eval/metrics.server";
import { translationQualitySignals } from "~/lib/eval/signals.server";
import type { Route } from "./+types/admin-metrics";
import { requireOperator } from "~/lib/auth/session.server";
import { LANG_LABELS, type Area } from "~/lib/languages";
import { getMetrics, observationWeeks } from "~/lib/metrics.server";
import { POSITIONS } from "~/lib/stances";
import { villageName } from "~/lib/village-name";
import { villagesEnabled } from "~/lib/villages-enabled.server";
import { m } from "~/paraglide/messages.js";
import { Link } from "react-router";

export function meta({}: Route.MetaArgs) {
  return [{ title: m.metrics_title() }];
}

const day = (d: Date) => d.toISOString().slice(0, 10);

// Visible only to operators (OPERATOR_EMAILS); return 404 for other members. Serialize dates as strings for JSON transport.
// Stance numbers are only ever aggregated across questions here: nothing in this data has a question id, and no screen calls the reader of the stances by area.
export async function loader({ request }: Route.LoaderArgs) {
  const { db } = await requireOperator(request);
  const now = new Date();
  const metrics = await getMetrics(db, now);
  const [history, qualitySignals, reading, articleReadings] = await Promise.all([
    evaluationHistory(db), translationQualitySignals(db), weeklyReadings(db, now),
    topArticleReadings(db, now, { includeVillages: villagesEnabled() }),
  ]);
  const weeks = observationWeeks(now).map(day);
  // The distance points are grouped by pair of areas, one cell per week (the points come in order of the weeks).
  const pairs: Array<{ a: Area; b: Area; cells: Array<{ questions: number; people: number; sumDistance: number; mean: number | null }> }> = [];
  for (const p of metrics.stanceDistance) {
    let pair = pairs.find((x) => x.a === p.a && x.b === p.b);
    if (!pair) pairs.push((pair = { a: p.a, b: p.b, cells: [] }));
    pair.cells.push({ questions: p.questions, people: p.people, sumDistance: p.sumDistance, mean: p.mean });
  }
  return {
    motionDelivery: await recentMotionDelivery(db),
    history,
    questionReportsLabel: m.post_ask_reports_title(),
    qualitySignals,
    reading: { ...reading, sourceLabels: readingSourceLabels() },
    articleReadings: {
      ...articleReadings,
      villages: articleReadings.villages?.map(({ systemLang, name, ...row }) => ({
        ...row, name: row.kind === "shared" ? villageName({ language: systemLang, name }) : name,
      })) ?? null,
    },
    weeks,
    crossAreaReplyRate: metrics.crossAreaReplyRate.map((w) => ({ ...w, weekStart: day(w.weekStart) })),
    insightful: metrics.crossAreaInsightful.map((w) => ({ ...w, weekStart: day(w.weekStart) })),
    update: metrics.crossAreaUpdate.map((w) => ({ ...w, weekStart: day(w.weekStart) })),
    active: metrics.activeMembers.map((w) => ({ ...w, weekStart: day(w.weekStart) })),
    retention: metrics.retention.map((c) => ({ ...c, cohortWeek: day(c.cohortWeek) })),
    firstParticipation: metrics.firstParticipation.map((c) => ({ ...c, cohortWeek: day(c.cohortWeek) })),
    direction: { from: day(metrics.directionMatrix.from), rows: metrics.directionMatrix.rows, insightful: metrics.directionMatrix.insightful, replies: metrics.directionMatrix.replies },
    distance: pairs,
    firstStances: metrics.firstStances,
    questionLangs: metrics.questionLangs.map((r) => ({ ...r, weekStart: r.weekStart === null ? null : day(r.weekStart) })),
    publications: metrics.publications,
    sustainedWriters: metrics.sustainedWriters,
    reports: metrics.reports,
    accountsDeleted: metrics.accountsDeleted,
    postsByVia: metrics.postsByVia,
  };
}

function duration(seconds: number): string {
  if (seconds < 3600) return m.metrics_minutes({ n: Math.max(1, Math.round(seconds / 60)) });
  if (seconds < 48 * 3600) return m.metrics_hours({ n: Math.round(seconds / 360) / 10 });
  return m.metrics_days({ n: Math.round(seconds / 8640) / 10 });
}

type Data = Route.ComponentProps["loaderData"];

function Scale({ data }: { data: Data }) {
  const { active, retention, firstParticipation, publications, postsByVia, accountsDeleted } = data;
  const currentWeek = data.weeks.at(-1)!;
  return <section aria-labelledby="scale">
    <h2 id="scale" className="heading-2 heading-section">{m.stats_scale()}</h2>
    <section aria-labelledby="active">
      <WeeklyMetric id="active" title={m.metrics_active_title()} currentWeek={currentWeek} unit="count"
        points={active.map(w => ({ week: w.weekStart, value: w.members }))} />
      <Breakdown id="active">
        <p className="ui-help text-muted-foreground">{m.metrics_active_help()}</p>
        <OperatorTable caption={m.metrics_active_title()} headers={[m.metrics_col_week(), m.metrics_col_active()]}
          rows={active.map(w => [w.weekStart, int(w.members)])} />
      </Breakdown>
    </section>
    <RateMetric id="retention" title={m.metrics_retention_title()} help={m.metrics_retention_help()} currentWeek={currentWeek}
      cohort rows={retention.map(w => ({ ...w, week: w.cohortWeek }))} />
    {(["stance", "post"] as const).map(kind =>
      <RateMetric key={kind} id={`first-${kind}`} title={kind === "stance" ? m.metrics_col_first_stance() : m.metrics_col_first_post()}
        help={m.metrics_first_help()} currentWeek={currentWeek} cohort
        rows={firstParticipation.map(w => ({ ...w[kind], week: w.cohortWeek }))} />)}
    <section aria-labelledby="publications" className="stats-totals space-y-2">
      <h3 id="publications" className="heading-3">{m.metrics_publications_title()}</h3>
      <Counts items={[
        [m.metrics_publications_topics(), int(publications.topics)],
        [m.metrics_publications_replies(), int(publications.replies)],
        [m.metrics_publications_first(), int(publications.firstAuthors)],
        [m.metrics_publications_second(), int(publications.secondAuthors)],
      ]} />
      <Breakdown id="publications">
        <p className="ui-help text-muted-foreground">{m.metrics_publications_help()}</p>
        <p className="ui-help text-muted-foreground">
          {m.metrics_publications_unknown({ topics: int(publications.undatedTopics), replies: int(publications.undatedReplies) })}
        </p>
      </Breakdown>
    </section>
    <FoldedMetric title={m.metrics_via_title()}>
      <OperatorTable caption={m.metrics_via_title()} compact headers={[m.metrics_via_col(), ...rateHeaders()]}
        rows={postsByVia.map(row => [row.via === "web" ? m.metrics_via_web() : m.metrics_via_api(),
          ...rateCells({ ...row, rate: row.numerator / row.denominator })])} />
      <p className="ui-help text-muted-foreground">{m.metrics_via_help()}</p>
    </FoldedMetric>
    <FoldedMetric title={m.metrics_departures()}>
      <p className="text-end">{m.observation_account_deletions({ count: accountsDeleted })}</p>
    </FoldedMetric>
  </section>;
}

function Reactions({ data }: { data: Data }) {
  const currentWeek = data.weeks.at(-1)!;
  return <section aria-labelledby="reactions">
    <h2 id="reactions" className="heading-2 heading-section">{m.stats_reactions()}</h2>
    <RateMetric id="replies" title={m.metrics_cross_title()} help={m.metrics_cross_help()} currentWeek={currentWeek}
      rows={data.crossAreaReplyRate.map(w => ({ ...w, week: w.weekStart, numerator: w.crossArea, denominator: w.topics }))} />
    <RateMetric id="insightful" title={m.metrics_insight_title()} help={m.metrics_insight_help()} currentWeek={currentWeek}
      rows={data.insightful.map(w => ({ ...w, week: w.weekStart }))} />
    <RateMetric id="updates" title={m.metrics_update_title()} help={m.metrics_update_help()} currentWeek={currentWeek}
      rows={data.update.map(w => ({ ...w, week: w.weekStart }))} />
  </section>;
}

// The two matrices share author totals, even for areas with only one kind of reaction.
function DirectionTable({ title, rows, cells }: {
  title: string; rows: Data["direction"]["rows"]; cells: Data["direction"]["insightful"];
}) {
  if (!cells.length) return <>
    <h4 className="heading-3">{title}</h4>
    <p>{m.metrics_unobserved()}</p>
  </>;
  const columns = [...new Set(cells.map(c => c.reactorArea))];
  return <div className="operator-table">
    <table className="stats-table whitespace-nowrap">
      <caption className="heading-3">{title}</caption>
      <thead><tr>
        <th scope="col" className="min-w-32 whitespace-normal">{m.metrics_dir_corner()}</th>
        {columns.map(area => <th scope="col" key={area}><AreaLabel area={area} /></th>)}
        <th scope="col" className="min-w-32 whitespace-normal">{m.metrics_dir_rows()}</th>
      </tr></thead>
      <tbody>{rows.map(row => {
        const own = cells.filter(c => c.authorArea === row.authorArea);
        const denominator = own[0]?.denominator ?? 0;
        return <tr key={row.authorArea}>
          <th scope="row"><AreaLabel area={row.authorArea} /></th>
          {denominator === 0
            ? <td colSpan={columns.length}>{m.metrics_unobserved()}</td>
            : columns.map(area => {
              const cell = own.find(c => c.reactorArea === area);
              return <td key={area}>{fraction({ numerator: cell?.numerator ?? 0, denominator, people: cell?.people ?? 0 })}</td>;
            })}
          <td>{int(row.entries)} / {int(row.authors)}</td>
        </tr>;
      })}</tbody>
    </table>
  </div>;
}

function LanguageAreas({ data }: { data: Data }) {
  const { weeks, direction, distance, firstStances, questionLangs, sustainedWriters } = data;
  const langs = [...new Set(questionLangs.map(row => row.lang))];
  return <section aria-labelledby="areas">
    <h2 id="areas" className="heading-2 heading-section">{m.metrics_areas_title()}</h2>
    <p role="note" className="rounded border border-notice-border bg-notice-soft p-2 ui-help">{m.metrics_small_numbers()}</p>
    <FoldedMetric title={m.metrics_dir_title()}>
      <p className="ui-help text-muted-foreground">{m.metrics_dir_help({ from: direction.from })}</p>
      {direction.rows.length === 0 ? <p>{m.metrics_unobserved()}</p> : <>
        <DirectionTable title={m.metrics_dir_insightful()} cells={direction.insightful} rows={direction.rows} />
        <DirectionTable title={m.metrics_dir_replies()} cells={direction.replies} rows={direction.rows} />
      </>}
    </FoldedMetric>
    <FoldedMetric title={m.metrics_distance_title()}>
      <p className="ui-help text-muted-foreground">{m.metrics_distance_help()}</p>
      <OperatorTable caption={m.metrics_distance_title()} headers={[m.metrics_col_pair(), ...weeks]}
        rows={distance.map(({ a, b, cells }) => [
          <span key={`${a}-${b}`}><AreaLabel area={a} /> – <AreaLabel area={b} /></span>,
          ...cells.map(c => c.mean === null ? m.metrics_unobserved() : m.metrics_distance_cell({
            mean: c.mean.toFixed(2), sum: c.sumDistance.toFixed(2), questions: int(c.questions), people: int(c.people),
          })),
        ])} />
    </FoldedMetric>
    <FoldedMetric title={m.metrics_first_stances_title()}>
      <p className="ui-help text-muted-foreground">{m.metrics_first_stances_help()}</p>
      <AreaTable caption={m.metrics_first_stances_title()} rows={firstStances} hasData={row => row.people > 0}
        headers={[...POSITIONS.map(p => p === "agree" ? m.stance_agree() : p === "disagree" ? m.stance_disagree() : m.stance_neither()),
          m.metrics_col_questions(), m.metrics_col_people()]}
        cells={row => [...POSITIONS.map(p => fraction(row.counts[p])), int(row.questions), int(row.people)]} />
    </FoldedMetric>
    <FoldedMetric title={m.metrics_langs_title()}>
      <p className="ui-help text-muted-foreground">{m.metrics_langs_help()}</p>
      <OperatorTable caption={m.metrics_langs_title()}
        headers={[m.metrics_col_week(), ...langs.map(l => <span key={l} lang={l}>{LANG_LABELS[l]}</span>)]}
        rows={langs.length ? [...weeks, null].map(week => {
          const cells = questionLangs.filter(r => r.weekStart === week);
          return [week ?? m.metrics_col_whole_period(), ...langs.map(lang => {
            const cell = cells.find(c => c.lang === lang);
            return cell ? fraction(cell) : cells.length ? "—" : m.metrics_unobserved();
          })];
        }) : []} />
    </FoldedMetric>
    <FoldedMetric title={m.metrics_writers_title()}>
      <p className="ui-help text-muted-foreground">{m.metrics_writers_help()}</p>
      <AreaTable caption={m.metrics_writers_title()} rows={sustainedWriters} hasData={row => row.count > 0}
        headers={[m.metrics_col_writers()]} cells={row => [int(row.count)]} />
    </FoldedMetric>
  </section>;
}

export default function AdminMetrics({ loaderData }: Route.ComponentProps) {
  const { reports, motionDelivery } = loaderData;
  return <main className="stats-page operator-stats min-w-0">
    <header className="space-y-2">
      <h1 className="heading-1">{m.metrics_title()}</h1>
      <p className="ui-help">{m.stats_period()}</p>
      <div className="stats-key ui-help">
        <span className="text-muted-foreground">— {m.metrics_unobserved()}</span>
        <details>
          <summary className="w-fit cursor-pointer py-1">{m.stats_guide()}</summary>
          <p className="leading-relaxed">{m.metrics_note()}</p>
        </details>
      </div>
      <nav className="flex flex-wrap gap-x-4 gap-y-2 border-y py-3 ui-help" aria-label={m.metrics_title()}>
        <a className="link-prose" href="#scale">{m.stats_scale()}</a>
        <a className="link-prose" href="#reactions">{m.stats_reactions()}</a>
        <a className="link-prose" href="#areas">{m.metrics_areas_title()}</a>
        <a className="link-prose" href="#reading">{m.stats_reading_title()}</a>
        <a className="link-prose" href="#quality">{m.metrics_quality_title()}</a>
      </nav>
      <Link to="/admin/observation" className="link-prose ui-help">{m.nav_observation()}</Link>
    </header>
    <Scale data={loaderData} />
    <Reactions data={loaderData} />
    <LanguageAreas data={loaderData} />
    <section aria-labelledby="reading">
      <h2 id="reading" className="heading-2 heading-section">{m.stats_reading_title()}</h2>
      <ReadingMetrics readings={loaderData.reading} currentWeek={loaderData.weeks.at(-1)!} />
      <ArticleReadingMetrics readings={loaderData.articleReadings} />
      <FoldedMetric title={m.motion_delivery_title()}>
        <p className="ui-help text-muted-foreground">{m.motion_delivery_help()}</p>
        {motionDelivery.length ? <ul>{motionDelivery.map(row =>
          <li className="flex justify-between gap-2" key={row.day}><span>{row.day}</span>
            <span className="text-end">{m.motion_delivery_counts({ requests: row.requests, bytes: row.bytes })}</span>
          </li>)}</ul> : <p>{m.metrics_unobserved()}</p>}
      </FoldedMetric>
    </section>
    <section aria-labelledby="quality">
      <h2 id="quality" className="heading-2 heading-section">{m.metrics_quality_title()}</h2>
      <div className="stats-totals space-y-2">
        <h3 className="heading-3">{m.metrics_reports_title()}</h3>
        <Counts items={[
          [m.metrics_reports_open(), int(reports.open)],
          [m.metrics_reports_total(), int(reports.total)],
          [m.metrics_reports_resolved(), int(reports.resolved)],
          [m.metrics_reports_auto(), int(reports.autoResolved)],
          [m.metrics_reports_median(), reports.medianResolutionSeconds === null ? "—" : duration(reports.medianResolutionSeconds)],
        ]} />
      </div>
      <QualityMetrics history={loaderData.history} signals={loaderData.qualitySignals} />
      <p className="mt-3"><Link className="link-prose" to="/admin/ai-question-reports">{loaderData.questionReportsLabel}</Link></p>
    </section>
  </main>;
}
