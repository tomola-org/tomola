import { Link } from "react-router";
import { LocalTime } from "~/components/local-time";
import { FoldedMetric, OperatorTable, WeeklyMetric, int, percent } from "~/components/operator-metrics";
import { Breakdown } from "~/components/stats-figures";
import type { topArticleReadings, VillageArticleReadingRow, weeklyReadings } from "~/lib/reading-counts.server";
import type { readingSourceLabels } from "~/lib/reading-stats-view";
import { villagePath } from "~/lib/village-name";
import { m } from "~/paraglide/messages.js";

type WeeklyReadings = Awaited<ReturnType<typeof weeklyReadings>> & { sourceLabels: ReturnType<typeof readingSourceLabels> };

export function ReadingMetrics({ readings, currentWeek }: { readings: WeeklyReadings; currentWeek: string }) {
  const { weeks, since, readStartedOn, sourceLabels } = readings;
  const missing = m.metrics_unobserved();
  const ratio = ({ reads, readViews, rate }: typeof weeks[number]) =>
    rate === null ? missing : `${percent(rate)} · ${int(reads)} / ${int(readViews)}`;
  const shares = weeks.map(({ week, readObserved, reads, translated }) => readObserved && reads > 0
    ? { week, value: translated / reads, detail: m.metrics_reading_fraction({ translated: int(translated), total: int(reads) }) }
    : { week, value: null });
  const help = m.metrics_reading_share_help({ start: readStartedOn });
  return <>
    <div className="grid gap-x-6 sm:grid-cols-2">
      <WeeklyMetric id="reads" title={m.stats_reading_reads()} unit="count" currentWeek={currentWeek}
        points={weeks.map(row => ({ week: row.week, value: row.readObserved ? row.reads : null }))} />
      <WeeklyMetric id="browser" title={m.stats_reading_browser()} unit="count" currentWeek={currentWeek}
        points={weeks.map(row => ({ week: row.week, value: row.observed ? row.opens : null }))} />
      <WeeklyMetric id="read-share" title={m.metrics_reading_ratio()} unit="rate" currentWeek={currentWeek}
        points={weeks.map(row => ({ week: row.week, value: row.rate,
          detail: row.rate === null ? undefined : `${int(row.reads)} / ${int(row.readViews)}` }))} />
      <WeeklyMetric id="translated" title={m.stats_reading_translated()} unit="rate" currentWeek={currentWeek} points={shares} />
    </div>
    <Breakdown id="reading">
      <p className="ui-help text-muted-foreground">{m.stats_reading_help()}</p>
      <p className="ui-help text-muted-foreground">{m.stats_reading_opens_help()}</p>
      <p className="ui-help text-muted-foreground">{m.stats_reading_translation_help()}</p>
      <p className="ui-help text-muted-foreground">{m.stats_reading_since({ since: readStartedOn })}</p>
      <p className="ui-help text-muted-foreground">{help}</p>
      {since && <p className="ui-help text-muted-foreground">{m.stats_reading_opens_since({ since })}</p>}
      <OperatorTable caption={m.stats_weekly_reads()}
        headers={[m.metrics_col_week(), m.stats_reading_reads(), m.stats_reading_browser(), m.metrics_reading_ratio(), m.stats_reading_translated()]}
        rows={weeks.map((row, i) => {
          const share = shares[i];
          return [row.week, row.readObserved ? int(row.reads) : missing, row.observed ? int(row.opens) : missing,
            ratio(row), share.value === null ? missing : `${percent(share.value)} · ${share.detail}`];
        })} />
    </Breakdown>
    <FoldedMetric title={m.metrics_reading_sources()}>
      <p className="ui-help text-muted-foreground">{help}</p>
      <OperatorTable caption={m.metrics_reading_sources()}
        headers={[m.metrics_col_week(), m.metrics_reading_source(), m.stats_reading_reads(), m.stats_reading_browser(), m.metrics_reading_ratio()]}
        rows={weeks.filter(row => row.readObserved).flatMap(row => row.sources.map(item => [
          row.week, sourceLabels[item.source], int(item.reads), int(item.readViews), item.rate === null ? missing : percent(item.rate),
        ]))} />
    </FoldedMetric>
    <FoldedMetric title={m.metrics_reading_pairs()}>
      <p className="ui-help text-muted-foreground">{m.metrics_reading_help()}</p>
      <OperatorTable caption={m.metrics_reading_pairs()}
        headers={[m.metrics_col_week(), m.metrics_reading_source_lang(), m.metrics_reading_read_lang(), m.stats_count()]}
        rows={weeks.flatMap(row => row.pairs.length
          ? row.pairs.map(pair => [row.week, pair.sourceLang, pair.readLang, int(pair.count)])
          : [[row.week, "—", "—", row.observed ? "0" : m.metrics_unobserved()]])} />
    </FoldedMetric>
  </>;
}

type ArticleReadingMetricsData = Omit<Awaited<ReturnType<typeof topArticleReadings>>, "villages"> & {
  villages: Omit<VillageArticleReadingRow, "systemLang">[] | null;
};

type ReadingCounts = Pick<ArticleReadingMetricsData["articles"][number],
  "browser" | "translated" | "markdown" | "api" | "mcp" | "crawler">;

const countLabels = () => [m.stats_reading_browser(), m.metrics_article_reading_original(), m.metrics_article_reading_translated(),
  m.stats_reading_markdown(), "API", "MCP", m.stats_reading_crawler()];
const counts = (row: ReadingCounts) =>
  [row.browser, row.browser - row.translated, row.translated, row.markdown, row.api, row.mcp, row.crawler].map(int);

export const articleLabels = () => [...countLabels(), m.stats_reading_reads(), m.metrics_article_reading_end()];
const countWithShare = (count: number, opens: number) => opens > 0 ? `${int(count)} (${percent(count / opens)})` : int(count);

export function articleCounts(row: ReadingCounts & { readCount: number; readViews: number; endCount: number; endViews: number },
  measured: boolean) {
  return [...counts(row), measured ? countWithShare(row.readCount, row.readViews) : m.metrics_unobserved(),
    countWithShare(row.endCount, row.endViews)];
}

export function ArticleMeasurementHelp({ readStartedOn, endStartedOn }: { readStartedOn: string; endStartedOn: string }) {
  return <>
    <p className="ui-help text-muted-foreground">{m.metrics_reading_share_help({ start: readStartedOn })}</p>
    <p className="ui-help text-muted-foreground">{m.metrics_article_reading_end_help({ start: endStartedOn })}</p>
  </>;
}

export function ArticleReadingMetrics({ readings }: { readings: ArticleReadingMetricsData }) {
  const { start, end, startedAt, articles, concentration, villages } = readings;
  const { publicArticles, readArticles, totalBrowser, topCount, topBrowser, topShare } = concentration;
  const breadth = `${int(readArticles)} / ${int(publicArticles)}`;
  const coverage = publicArticles > 0 ? `${breadth} (${percent(readArticles / publicArticles)})` : breadth;
  return <section aria-labelledby="article-reading-metrics" className="mt-4">
    <div className="space-y-2">
      <h3 id="article-reading-metrics" className="heading-3">{m.metrics_article_reading_title()}</h3>
      <Link className="link-prose" to="/admin/metrics/articles">{m.metrics_article_reading_all()}</Link>
      <p className="ui-help text-muted-foreground">{m.metrics_article_reading_period({ start, end })}</p>
      <p>{m.metrics_article_reading_coverage({ coverage })}</p>
      <h4 className="ui-help font-semibold">{m.metrics_article_reading_concentration_title()}</h4>
      <p>{topShare !== null && topCount !== null && topBrowser !== null
        ? m.metrics_article_reading_concentration_share({ topCount: int(topCount), readArticles: int(readArticles), share: percent(topShare), topBrowser: int(topBrowser), totalBrowser: int(totalBrowser) })
        : m.metrics_article_reading_concentration_unavailable({ readArticles: int(readArticles) })}</p>
    </div>
    {villages !== null && <FoldedMetric title={m.metrics_article_reading_villages_title()}>
      <p className="ui-help text-muted-foreground">{m.metrics_article_reading_villages_help()}</p>
      {villages.length === 0 ? <p>{m.metrics_article_reading_empty()}</p> :
        <OperatorTable caption={m.metrics_article_reading_villages_title()}
          headers={[m.metrics_article_reading_village(), m.metrics_article_reading_articles(), ...countLabels()]}
          rows={villages.map(row => [
            row.kind === "shared" ? <Link key={row.slug} to={villagePath(row.slug)} className="underline">{row.name}</Link>
              : row.kind === "personal" ? m.metrics_article_reading_personal_villages() : m.metrics_article_reading_no_village(),
            int(row.articles), ...counts(row),
          ])} />}
    </FoldedMetric>}
    <FoldedMetric title={m.metrics_article_reading_top_title()}>
      {startedAt && <p className="ui-help text-muted-foreground">
        <LocalTime iso={startedAt.toISOString()} formatLabel={at => m.metrics_article_reading_since({ at })} />
      </p>}
      <p className="ui-help text-muted-foreground">{m.metrics_article_reading_help()}</p>
      <ArticleMeasurementHelp readStartedOn={readings.readStartedOn} endStartedOn={readings.endStartedOn} />
      {articles.length === 0 ? <p>{m.metrics_article_reading_empty()}</p> :
        <OperatorTable caption={m.metrics_article_reading_top_title()} headers={[m.metrics_article_reading_article(), ...articleLabels()]}
          rows={articles.map(row => [
            <Link key={row.id} to={`/t/${row.id}`} className="underline">{row.title || m.headline_empty()}</Link>, ...articleCounts(row, end >= readings.readStartedOn),
          ])} />}
    </FoldedMetric>
  </section>;
}
