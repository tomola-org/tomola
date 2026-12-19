import { data } from "react-router";
import { QuestionScreen } from "~/components/question-screen";
import type { Route } from "./+types/post-ask-ai";
import { requireMember } from "~/lib/auth/session.server";
import { privateQuestionCacheMiddleware } from "~/lib/http/private-question-cache.server";
import { postAskAiEnabled } from "~/lib/ai-question-config.server";
import { readableQuestionPost } from "~/lib/ai-question-materials.server";
import { aiQuestionLabels } from "~/lib/ai-question-labels.server";
import { AI_QUESTION_LIMITS } from "~/lib/ai-questions";
import { displayLangFor } from "~/lib/display-lang.server";
import { aiOpenLinks } from "~/lib/open-in-ai.server";
import { parseId } from "~/lib/params.server";
export const middleware = [privateQuestionCacheMiddleware];
export const headers = () => ({ "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex" });
export async function loader({ request, params }: Route.LoaderArgs) {
  if (!postAskAiEnabled()) throw data("Not found", { status: 404 });
  const { db, user, profile } = await requireMember(request);
  const topicId = parseId(params.id);
  const topic = await readableQuestionPost(db, topicId);
  if (!topic) throw data("Not found", { status: 404 });
  const language = displayLangFor(request, profile);
  return { topicId, path: `/t/${topicId}`, targetLabel: topic.title ?? `/t/${topicId}`, ownerId: user.id, language, labels: aiQuestionLabels(), maxQuestionChars: AI_QUESTION_LIMITS.questionChars,
    aiOpen: aiOpenLinks(request, profile, `/t/${topicId}`, { page: 1 }) };
}
export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.labels.title }, { name: "robots", content: "noindex, nofollow" }];
}

export default function PostAskAi({ loaderData }: Route.ComponentProps) {
  return <QuestionScreen key={`${loaderData.ownerId}:${loaderData.topicId}:${loaderData.language}`} view={loaderData} />;
}
