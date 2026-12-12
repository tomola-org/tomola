import { data } from "react-router";
import type { Route } from "./+types/draft-translation-status";
import { requireMember } from "~/lib/auth/session.server";
import { draftTranslationPreviewEnabled } from "~/lib/draft-translation-config.server";
import { draftTranslationProgress } from "~/lib/draft-translations.server";
import { parseIdOrNull } from "~/lib/params.server";

const headers = { "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex" };

export async function loader({ request, params }: Route.LoaderArgs) {
  if (!draftTranslationPreviewEnabled()) throw data("Not found", { status: 404, headers });
  const { db, user } = await requireMember(request);
  const id = parseIdOrNull(params.id);
  const state = id === null ? null : await draftTranslationProgress(db, id, user.id, new URL(request.url).searchParams.get("translation"));
  if (!state) throw data("Not found", { status: 404, headers });
  return data({ state }, { headers });
}
