import { data } from "react-router";
import type { Route } from "./+types/draft-translation-status";
import { requireMember } from "~/lib/auth/session.server";
import { drafts } from "~/lib/db/schema";
import { draftTranslationPreviewEnabled } from "~/lib/draft-translation-config.server";
import { draftTranslationStatus, draftTranslationTarget, topicDraftForTranslation } from "~/lib/draft-translations.server";
import { parseIdOrNull } from "~/lib/params.server";

const headers = { "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex" };

export async function loader({ request, params }: Route.LoaderArgs) {
  if (!draftTranslationPreviewEnabled()) throw data("Not found", { status: 404, headers });
  const { db, user } = await requireMember(request);
  const id = parseIdOrNull(params.id);
  const [draft] = id === null ? [] : await db.select().from(drafts).where(topicDraftForTranslation(id, user.id));
  const lang = draft && draftTranslationTarget(draft, new URL(request.url).searchParams.get("translation"));
  if (!draft || !lang) throw data("Not found", { status: 404, headers });
  const { state, reports } = await draftTranslationStatus(db, draft, lang);
  return data({ state: reports.some(report => report.state === "pending") ? "pending" : state }, { headers });
}
