import { Link } from "react-router";
import { OperatorTable } from "~/components/operator-metrics";
import { ArticleMeasurementHelp, articleCounts, articleLabels } from "~/components/reading-metrics";
import { articleMetrics } from "~/lib/article-metrics.server";
import { requireOperator } from "~/lib/auth/session.server";
import { m } from "~/paraglide/messages.js";
import type { Route } from "./+types/admin-metrics-articles";

export function meta() {
  return [{ title: m.metrics_article_reading_all() }];
}

export async function loader({ request }: Route.LoaderArgs) {
  const { db } = await requireOperator(request);
  const metrics = await articleMetrics(db, new URL(request.url).searchParams, new Date());
  // Keep shared labels on the server to avoid splitting other screens' message bundles.
  return { ...metrics, labels: {
    previous: m.page_prev(), next: m.page_next(), order: m.home_order_label(), newest: m.home_order_created(),
    date: m.moderation_log_col_date(), apply: m.glossary_filter_apply(), metrics: m.nav_metrics(),
  } };
}

const field = "block min-w-0 w-full rounded-md border bg-background px-2 py-1.5 text-base";
const label = "min-w-0 flex-1 basis-40 ui-help";
const link = "link-prose underline";

export default function ArticleMetrics({ loaderData }: Route.ComponentProps) {
  const { labels, filters, readStartedOn, endStartedOn, page, daily, before, after } = loaderData;
  const { start, end, q, order } = filters;
  const list = { ...filters, ...(before && { before }), ...(after && { after }) };
  const selected: Record<string, string> = daily ? { article: String(daily.id) } : {};
  const url = (values: Record<string, string>) => "?" + new URLSearchParams(values);
  const preset = (range: string) => url({ range, q, order, ...selected });
  const previous = page?.before ? url({ ...filters, before: page.before })
    : daily?.newer ? url({ ...list, ...selected, until: daily.newer }) : null;
  const next = page?.after ? url({ ...filters, after: page.after })
    : daily?.older ? url({ ...list, ...selected, until: daily.older }) : null;
  const headers = articleLabels();
  return <main className="stats-page operator-stats min-w-0 space-y-4">
    <Link to={daily ? url(list) : "/admin/metrics"} className={link}>{daily ? m.metrics_article_reading_all() : labels.metrics}</Link>
    <h1 className="heading-1">{daily ? m.metrics_article_reading_daily() : m.metrics_article_reading_all()}</h1>
    {daily && <Link className={link} to={`/t/${daily.id}`}>#{daily.id} · {daily.title || m.headline_empty()}</Link>}
    <div className="flex flex-wrap gap-x-4 gap-y-2">
      {[7, 30, 90].map(days => <Link key={days} className={link} to={preset(String(days))}>{m.metrics_article_reading_days({ days })}</Link>)}
      <Link className={link} to={preset("all")}>{m.metrics_article_reading_all_time()}</Link>
    </div>
    <form key={url(list)} method="get" className="flex min-w-0 flex-wrap items-end gap-3">
      <label className={label}>{m.metrics_article_reading_start()}
        <input type="date" required name="start" defaultValue={start} className={field} />
      </label>
      <label className={label}>{m.metrics_article_reading_end_date()}
        <input type="date" required name="end" defaultValue={end} className={field} />
      </label>
      {daily ? <>
        <input type="hidden" name="article" value={daily.id} />
        <input type="hidden" name="q" value={q} />
        <input type="hidden" name="order" value={order} />
      </> : <>
        <label className={label}>{m.metrics_article_reading_find()}
          <input type="search" name="q" defaultValue={q} className={field} />
        </label>
        <label className={label}>{labels.order}
          <select name="order" defaultValue={order} className={field}>
            <option value="most">{m.metrics_article_reading_most()}</option>
            <option value="least">{m.metrics_article_reading_least()}</option>
            <option value="new">{labels.newest}</option>
          </select>
        </label>
      </>}
      <button type="submit" className="rounded-md border px-3 py-1.5">{labels.apply}</button>
    </form>
    <ArticleMeasurementHelp readStartedOn={readStartedOn} endStartedOn={endStartedOn} />
    {page && (page.rows.length ? <>
      <p className="ui-help">{m.metrics_article_reading_select()}</p>
      <OperatorTable caption={m.metrics_article_reading_all()} headers={[m.metrics_article_reading_article(), ...headers]}
        rows={page.rows.map(row => [
          <Link key={row.id} className={link} to={url({ ...list, article: String(row.id) })}>#{row.id} · {row.title || m.headline_empty()}</Link>,
          ...articleCounts(row, end >= readStartedOn),
        ])} />
    </> : <p>{m.metrics_article_reading_no_match()}</p>)}
    {daily && <OperatorTable caption={m.metrics_article_reading_daily()} headers={[labels.date, ...headers]}
      rows={daily.rows.map(row => [row.day, ...articleCounts(row, row.day >= readStartedOn)])} />}
    {(previous || next) && <nav className="flex flex-wrap gap-4">
      {previous && <Link rel="prev" className={link} to={previous}>{labels.previous}</Link>}
      {next && <Link rel="next" className={link} to={next}>{labels.next}</Link>}
    </nav>}
  </main>;
}
