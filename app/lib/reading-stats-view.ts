import type { PublicStats } from "./public-stats.server";
import type { StatsSection } from "./public-stats-view";
import { m } from "~/paraglide/messages.js";

export const readingSourceLabels = () => ({ share_link: m.stats_reading_share(), search: m.stats_reading_search(), social: m.stats_reading_social(),
  ai: m.stats_reading_ai(), other_site: m.stats_reading_other(), none: m.stats_reading_none(), internal: m.stats_reading_internal() });
export const readingMethodLabels = () => ({ markdown: m.stats_reading_markdown(), api: "API", mcp: "MCP", ai_crawler: m.stats_reading_crawler() });

export function readingStatsSection(reading: PublicStats["reading"], currentWeek: string): StatsSection {
  const small = (value: number | null) => value === null ? m.stats_small() : String(value);
  const percent = (value: number | null) => value === null ? m.stats_small() : `${(value * 100).toFixed(1)}%`;
  const sourceLabels = readingSourceLabels(), methodLabels = readingMethodLabels();
  const week = (value: string) => value === currentWeek ? m.stats_partial({ week: value }) : value;
  const cell = (observed: boolean, value: string) => observed ? value : m.stats_unmeasured();
  const { cumulative, readStartedOn, since, measured } = reading;
  const share = (value: typeof cumulative.translated) => value.denominator === 0 ? "—" : percent(value.rate);
  return { id: "reading", title: m.stats_reading_title(), notes: [
    m.stats_reading_help(), m.stats_reading_dedupe(), m.stats_reading_since({ since: readStartedOn }),
    m.stats_reading_opens_help(), m.stats_reading_translation_help(), m.stats_reading_source_help(), m.stats_reading_tools_help(),
  ], tables: [
    {
      caption: m.stats_reading_cumulative(), showCaption: true,
      highlights: [
        { label: m.stats_reading_reads(), value: cell(measured, small(cumulative.count)) },
        { label: m.stats_reading_translated(), value: cell(measured, share(cumulative.translated)) },
      ],
      headers: [m.stats_reading_measure(), m.stats_count(), m.metrics_col_rate()],
      rows: [
        [m.stats_reading_reads(), cell(measured, small(cumulative.count)), "—"],
        [m.stats_reading_translated(), cell(measured, small(cumulative.translated.numerator)), cell(measured, share(cumulative.translated))],
        ...cumulative.sources.map(item => [sourceLabels[item.source], cell(measured, small(item.numerator)), cell(measured, share(item))]),
      ],
    },
    ...(since ? [{
      caption: m.stats_reading_opens_since({ since }), showCaption: true,
      headers: [m.stats_reading_measure(), m.stats_count()],
      rows: [
        [m.stats_reading_browser(), small(cumulative.opens)],
        ...cumulative.methods.map(item => [methodLabels[item.method], small(item.count)]),
      ],
    }] : []),
    { caption: m.stats_weekly_reads(), showCaption: true,
      headers: [m.metrics_col_week(), m.stats_reading_reads(), m.stats_reading_translated(), m.stats_reading_browser()],
      rows: reading.weeks.map(row => [week(row.week), cell(row.observed, small(row.count)),
        cell(row.observed, share(row.translated)), cell(row.opensObserved, small(row.opens))]) },
    { caption: m.stats_reading_sources(), showCaption: true, headers: [m.metrics_col_week(), ...Object.values(sourceLabels)],
      rows: reading.weeks.map(row => [week(row.week), ...row.sources.map(source => cell(row.observed, share(source)))]) },
    { caption: m.stats_reading_tools(), headers: [m.metrics_col_week(), ...Object.values(methodLabels)],
      rows: reading.weeks.map(row => [week(row.week), ...row.methods.map(method => cell(row.opensObserved, small(method.count)))]) },
  ] };
}
