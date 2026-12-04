import { getSessionCookie } from "better-auth/cookies";
import { and, eq } from "drizzle-orm";
import { getSessionProfile } from "~/lib/auth/session.server";
import { getDb } from "~/lib/db/client.server";
import { entries } from "~/lib/db/schema";
import { enabledLangs } from "~/lib/enabled-langs.server";
import { isLang, originalLanguageOf } from "~/lib/languages";
import { parseIdOrNull } from "~/lib/params.server";
import { indexingOriginFor } from "~/lib/search-indexing-config.server";
import { publicIndexTopic } from "~/lib/topic-indexing.server";
import { getRequestUiLocale, negotiateUiLocale, setRequestDocumentLocale } from "./locale.server";

export async function prepareSearchUiLocale(request: Request): Promise<void> {
  if (!indexingOriginFor(request)) return;
  const url = new URL(request.url);
  const principles = /^\/principles(?:\.data)?\/?$/.test(url.pathname);
  const topic = /^\/t\/([1-9]\d*)(?:\.data|\/translations)?\/?$/.exec(url.pathname);
  if (!principles && !topic) return;
  const enabled = enabledLangs();
  const asked = url.searchParams.get("lang");
  const ui = negotiateUiLocale(request, enabled, getRequestUiLocale(request));
  if (ui.source === "cookie" || ui.source === "profile") return;
  if (isLang(asked) && enabled.includes(asked)) {
    setRequestDocumentLocale(request, asked, true);
    return;
  }
  if (asked !== null || ui.source !== "default" || request.headers.get("Accept-Language")?.trim()) return;
  const profile = !principles && getSessionCookie(request) ? await getSessionProfile(request) : null;
  if (profile?.displayLang || profile?.readLangs.length) return;
  let original = "ja";
  if (topic) {
    const id = parseIdOrNull(topic[1]);
    if (id === null) return;
    const [source] = await (await getDb()).select({ lang: entries.lang, langCode: entries.langCode })
      .from(entries).where(and(eq(entries.id, id), publicIndexTopic()));
    if (!source) return;
    original = originalLanguageOf(source);
  }
  if (isLang(original) && enabled.includes(original)) setRequestDocumentLocale(request, original, false);
}
