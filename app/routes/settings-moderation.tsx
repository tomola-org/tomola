import { data, Link } from "react-router";
import type { Route } from "./+types/settings-moderation";
import { appealActionText, appealStatusText } from "~/components/appeal-action";
import { CursorPagination } from "~/components/pagination";
import { PageHeader } from "~/components/page-header";
import { reasonLabel } from "~/components/reason-label";
import { MEMBER_CONTENT_HEADERS } from "~/lib/api/http.server";
import { listModerationRecords } from "~/lib/appeals.server";
import { requireMember } from "~/lib/auth/session.server";
import { privateCacheMiddleware } from "~/lib/http/private-cache.server";
import { m } from "~/paraglide/messages.js";

export const middleware = [privateCacheMiddleware];
export function headers() { return MEMBER_CONTENT_HEADERS; }
export function meta() { return [{ title: m.moderation_records_title() }]; }

export async function loader({ request }: Route.LoaderArgs) {
  const { db, user } = await requireMember(request);
  const params = new URL(request.url).searchParams;
  if (params.has("before") && params.has("after")) throw data("Bad request", { status: 400 });
  return listModerationRecords(db, user.id, {
    before: params.get("before") ?? undefined, after: params.get("after") ?? undefined,
  });
}

export default function ModerationRecords({ loaderData }: Route.ComponentProps) {
  const { items, previous, next } = loaderData;
  return (
    <main className="space-y-4 break-words">
      <PageHeader title={m.moderation_records_title()}
        actions={<Link to="/settings#settings-records" className="ui-meta link-ui">{m.settings_title()}</Link>} />
      {items.length === 0 && <p>{m.moderation_log_empty()}</p>}
      <ol className="divide-y">
        {items.map(item => (
          <li key={item.actionId} className="space-y-1 py-3">
            <time className="ui-meta text-muted-foreground" dateTime={item.date}>{item.date}</time>
            <h2 className="font-semibold">
              <Link to={`/appeal/${item.actionId}`} className="underline">{appealActionText(item.action, item.until)}</Link>
            </h2>
            <p className="ui-meta">{m.notification_reason({ reason: reasonLabel(item.reason) })}</p>
            {item.note && <p className="whitespace-pre-wrap text-sm">{m.notification_note({ note: item.note })}</p>}
            <p className="text-sm">{appealStatusText(item.status, item.reversed)}</p>
          </li>
        ))}
      </ol>
      <CursorPagination previous={previous} next={next} />
    </main>
  );
}
