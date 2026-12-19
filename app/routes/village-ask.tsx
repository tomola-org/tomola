import { data } from "react-router";
import type { Route } from "./+types/village-ask";
import { QuestionScreen } from "~/components/question-screen";
import { requireMember } from "~/lib/auth/session.server";
import { privateQuestionCacheMiddleware } from "~/lib/http/private-question-cache.server";
import { postAskAiEnabled } from "~/lib/ai-question-config.server";
import { questionVillage } from "~/lib/ai-question-materials.server";
import { personalVoiceVillage } from "~/lib/personal-villages.server";
import { villageBySlug } from "~/lib/villages.server";
import { isSharedVillageKind } from "~/lib/villages";
import { aiQuestionLabels } from "~/lib/ai-question-labels.server";
import { displayLangFor } from "~/lib/display-lang.server";
import { AI_QUESTION_LIMITS } from "~/lib/ai-questions";

export const middleware = [privateQuestionCacheMiddleware];
export const headers = () => ({ "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex" });
export async function loader({ request, params }: Route.LoaderArgs) {
  if (!postAskAiEnabled()) throw data("Not found", { status: 404 });
  const { db, user, profile } = await requireMember(request);
  const { handle, slug } = params as { handle?: string; slug?: string };
  const village = handle ? await personalVoiceVillage(db, handle) : await villageBySlug(db, slug ?? "");
  if (!village || (!handle && !isSharedVillageKind(village.kind)) || !await questionVillage(db, village.id)) throw data("Not found", { status: 404 });
  return { ownerId: user.id, village: true, path: handle ? `/v/personal/${handle}` : `/v/${slug}`, targetLabel: village.slug ?? "", language: displayLangFor(request, profile),
    labels: aiQuestionLabels(), maxQuestionChars: AI_QUESTION_LIMITS.questionChars };
}
export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.labels.title }, { name: "robots", content: "noindex, nofollow" }];
}
export default function VillageAsk({ loaderData }: Route.ComponentProps) {
  return <QuestionScreen key={`${loaderData.ownerId}:${loaderData.path}:${loaderData.language}`} view={loaderData} />;
}
