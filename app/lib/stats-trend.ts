import { m } from "~/paraglide/messages.js";

// Kept apart from the public statistics view, so pages that only draw the figures do not load all of its text.
type WeeklyValue = number | "small" | "unmeasured";
export type StatsTrend = { unit: "count" | "rate"; points: { week: string; value: WeeklyValue }[] };
export type StatsPreview = { title: string; period?: string; value: string; trend?: StatsTrend };

export function formatWeekly(value: WeeklyValue, unit: StatsTrend["unit"]) {
  if (value === "small") return m.stats_small();
  if (value === "unmeasured") return m.stats_unmeasured();
  return unit === "rate" ? `${(value * 100).toFixed(1)}%` : String(value);
}
