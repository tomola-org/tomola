import type { Route } from "./+types/village-ask-action";
import { requireWriter } from "~/lib/auth/session.server";
import { assertSameOrigin } from "~/lib/http/csrf.server";
import { privateQuestionCacheMiddleware } from "~/lib/http/private-question-cache.server";
import { postAskAiEnabled } from "~/lib/ai-question-config.server";
import { displayLangFor } from "~/lib/display-lang.server";
import { personalVoiceVillage } from "~/lib/personal-villages.server";
import { villageBySlug } from "~/lib/villages.server";
import { isSharedVillageKind } from "~/lib/villages";
import { handlePrivateQuestion, questionJson } from "~/lib/post-ask-ai.server";

export const middleware = [privateQuestionCacheMiddleware];
export const loader = () => questionJson({ error: "not_found" }, 405, { Allow: "POST" });
export async function action({ request, params }: Route.ActionArgs) {
  if (request.method !== "POST") return questionJson({ error: "invalid" }, 405, { Allow: "POST" });
  assertSameOrigin(request);
  const { db, user, profile } = await requireWriter(request);
  if (!postAskAiEnabled()) return questionJson({ error: "not_found" }, 404);
  const { handle, slug } = params as { handle?: string; slug?: string };
  const village = handle ? await personalVoiceVillage(db, handle) : await villageBySlug(db, slug ?? "");
  if (!village || (!handle && !isSharedVillageKind(village.kind))) return questionJson({ error: "not_found" }, 404);
  return handlePrivateQuestion(db, user.id, { kind: "village", id: village.id }, displayLangFor(request, profile), request);
}
