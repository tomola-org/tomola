import type { MiddlewareFunction } from "react-router";
import type { Route } from "./+types/village-embed";
import { errorResponse, guarded, memberResponse, methodNotAllowed, notFound } from "~/lib/api/http.server";
import { getDb } from "~/lib/db/client.server";
import { enabledLangs, isEnabledLang } from "~/lib/enabled-langs.server";
import { FEED_ITEMS, loadFeedItems } from "~/lib/feeds.server";
import { pickEnabledLang } from "~/lib/http/locale.server";
import { defaultLangOf } from "~/lib/languages";
import { siteUrl } from "~/lib/md/urls.server";
import { activeFeedVillage, publicVillageFeedsEnabled, VILLAGE_EMBED_DEFAULT_LIMIT } from "~/lib/village-feeds.server";
import { hitPublicReadLimit, rateLimitHeaders } from "~/lib/rate-limit.server";
import { renderVillageEmbed } from "~/lib/village-embed";
import { villageName } from "~/lib/village-name";
import { localizeVillage } from "~/lib/village-translations.server";
import { villageBySlug } from "~/lib/villages.server";
import { m } from "~/paraglide/messages.js";

const EMBED_HEADERS = {
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors *",
  "Referrer-Policy": "same-origin",
  Vary: "Accept-Language",
};

function embedHeaders(response: Response): Response {
  for (const [name, value] of Object.entries(EMBED_HEADERS)) response.headers.set(name, value);
  return response;
}

const isRead = (request: Request) => request.method === "GET" || request.method === "HEAD";

// Reject writes at the resource boundary without installing an action or involving the document layout.
export const middleware: MiddlewareFunction[] = [({ request }, next) =>
  isRead(request) ? next() : embedHeaders(methodNotAllowed(request, "text", "GET, HEAD"))];

export async function loader({ request, params }: Route.LoaderArgs) {
  if (!isRead(request)) return embedHeaders(methodNotAllowed(request, "text", "GET, HEAD"));
  if (!publicVillageFeedsEnabled()) return embedHeaders(notFound(request, "text"));

  return embedHeaders(await guarded(request, "text", "village-embed", async () => {
    const db = await getDb();
    const rate = await hitPublicReadLimit(db, request);
    if (rate && !rate.allowed) return errorResponse(request, "text", 429, "rate_limited", "Too many reads. Try again later.", rateLimitHeaders(rate));

    const query = new URL(request.url).searchParams;
    const langParam = query.get("lang");
    const enabled = enabledLangs();
    if (langParam !== null && !isEnabledLang(langParam)) return errorResponse(request, "text", 400, "invalid_lang", `?lang= must be one of the languages of this site: ${enabled.join(", ")}.`);
    const lang = langParam ?? pickEnabledLang(request.headers.get("Accept-Language"), enabled) ?? defaultLangOf(enabled);
    const limit = query.has("limit") ? Number(query.get("limit")) : VILLAGE_EMBED_DEFAULT_LIMIT;
    if (!/^[1-9][0-9]*$/.test(query.get("limit") ?? String(VILLAGE_EMBED_DEFAULT_LIMIT)) || !Number.isInteger(limit) || limit > FEED_ITEMS) {
      return errorResponse(request, "text", 400, "invalid_limit", `?limit= must be an integer from 1 to ${FEED_ITEMS}.`);
    }

    const village = await villageBySlug(db, params.slug);
    if (!activeFeedVillage(village)) return notFound(request, "text");
    const items = await loadFeedItems(db, { kind: "village", village }, lang, limit, { description: false });
    const localized = await localizeVillage(db, village, { displayLang: lang, readLangs: [] });
    const html = renderVillageEmbed({
      lang,
      theme: query.get("theme") === "dark" ? "dark" : "light",
      name: villageName(localized, lang),
      url: siteUrl(`/v/${encodeURIComponent(village.slug)}?lang=${lang}`),
      guideUrl: siteUrl("/help/village-blog.md"),
      items,
      empty: m.village_embed_empty({}, { locale: lang }),
      visit: m.village_embed_visit({}, { locale: lang }),
    });
    return memberResponse(request, html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
  }));
}
