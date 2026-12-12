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
  const cumulative = reading.cumulative;
  const share = (value: typeof cumulative.translated) => value.denominator === 0 ? "—" : percent(value.rate);
  const current = reading.weeks.find(row => row.week === currentWeek);
  const since = reading.since ? m.stats_reading_since({ since: reading.since }) : m.stats_unmeasured();
  const browserNotes = [m.stats_reading_help(), m.stats_reading_dedupe(), since, m.stats_reading_translation_help()];
  const sourceHelp = m.stats_reading_source_help(), toolsHelp = m.stats_reading_tools_help();
  return { id: "reading", title: m.stats_reading_title(), notes: [...browserNotes, sourceHelp, toolsHelp], tables: [
    ...(reading.since ? [{
      caption: m.stats_reading_cumulative(), showCaption: true, notes: [since],
      highlights: [
        { label: m.stats_reading_browser(), value: small(cumulative.count) },
        { label: m.stats_reading_translated(), value: share(cumulative.translated) },
      ],
      headers: [m.stats_reading_measure(), m.stats_count(), m.metrics_col_rate()],
      rows: [
        [m.stats_reading_browser(), small(cumulative.count), "—"],
        [m.stats_reading_translated(), small(cumulative.translated.numerator), share(cumulative.translated)],
        ...cumulative.sources.map(item => [sourceLabels[item.source], small(item.numerator), share(item)]),
        ...cumulative.methods.map(item => [methodLabels[item.method], small(item.count), "—"]),
      ],
    }] : []),
    { caption: m.stats_weekly_reads(), notes: browserNotes,
      preview: current && { period: m.stats_this_week(), value: cell(current.observed, small(current.count)) },
      headers: [m.metrics_col_week(), m.stats_count(), m.stats_reading_translated()],
      rows: reading.weeks.map(row => [week(row.week), cell(row.observed, small(row.count)), cell(row.observed, row.translated.denominator === 0 ? "—" : percent(row.translated.rate))]) },
    { caption: m.stats_reading_sources(), notes: [sourceHelp], headers: [m.metrics_col_week(), ...Object.values(sourceLabels)],
      rows: reading.weeks.map(row => [week(row.week), ...row.sources.map(source => cell(row.observed, source.denominator === 0 ? "—" : percent(source.rate)))]) },
    { caption: m.stats_reading_tools(), notes: [toolsHelp], headers: [m.metrics_col_week(), ...Object.values(methodLabels)],
      rows: reading.weeks.map(row => [week(row.week), ...row.methods.map(method => cell(row.observed, small(method.count)))]) },
  ] };
}
