import type { Route } from "./+types/feed";
import { authenticatePageRead } from "~/lib/api/page-read-auth.server";
import { errorResponse, guarded, memberResponse, methodNotAllowed, notFound } from "~/lib/api/http.server";
import { rssXml } from "~/lib/feed-xml";
import { authorFeedPath, buildFeed, feedAuthor, type FeedScope } from "~/lib/feeds.server";
import { enabledLangs, isEnabledLang } from "~/lib/enabled-langs.server";
import type { Lang } from "~/lib/languages";
import { rateLimitHeaders } from "~/lib/rate-limit.server";
import { publicReading } from "~/lib/public-reading.server";
import { villageBySlug } from "~/lib/villages.server";
import { activeFeedVillage, publicVillageFeedsEnabled } from "~/lib/village-feeds.server";

// Site, village and author feeds always use public topic visibility and the Markdown read limits.
export async function loader({ request, params }: Route.LoaderArgs) {
  if (request.method !== "GET" && request.method !== "HEAD") return methodNotAllowed(request, "text", "GET, HEAD");
  if (params.slug === undefined ? !publicReading() : !publicVillageFeedsEnabled()) return notFound(request, "text");
  return guarded(request, "text", "feed", async () => {
    // The read limit comes first, as for the other public reads: a request with a wrong ?lang= counts too.
    const authed = await authenticatePageRead(request);
    if (!authed.ok) return authed.response;
    const { db, rate } = authed.auth;
    const langParam = new URL(request.url).searchParams.get("lang");
    if (langParam !== null && !isEnabledLang(langParam)) return errorResponse(request, "text", 400, "invalid_lang", `?lang= must be one of the languages of this site: ${enabledLangs().join(", ")}.`, rate ? rateLimitHeaders(rate) : {});
    const lang = langParam as Lang | null;
    let scope: FeedScope = { kind: "all" };
    let selfPath = "/feed.xml";
    if (params.slug !== undefined) {
      const village = await villageBySlug(db, params.slug);
      // An ended village will have nothing new.
      if (!activeFeedVillage(village)) return notFound(request, "text");
      scope = { kind: "village", village };
      selfPath = `/v/${village.slug}/feed.xml`;
    } else if (params.handle !== undefined) {
      const author = await feedAuthor(db, params.handle);
      if (!author) return notFound(request, "text");
      scope = author;
      selfPath = authorFeedPath(author.handle);
    }
    const feed = await buildFeed(db, scope, lang, selfPath);
    return memberResponse(request, rssXml(feed), { rate, headers: { "Content-Type": "application/rss+xml; charset=utf-8" } });
  });
}
