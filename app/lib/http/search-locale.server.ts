import { getSessionCookie } from "better-auth/cookies";
import { and, eq } from "drizzle-orm";
import { getSessionProfile } from "~/lib/auth/session.server";
import { getDb } from "~/lib/db/client.server";
import { entries } from "~/lib/db/schema";
import { enabledLangs } from "~/lib/enabled-langs.server";
import { isLang, originalLanguageOf } from "~/lib/languages";
import { parseIdOrNull } from "~/lib/params.server";
import { READING_ONLY_PARAM } from "~/lib/reading-lang";
import { indexingOriginFor } from "~/lib/search-indexing-config.server";
import { SHARE_LANG_PARAM } from "~/lib/share-language";
import { publicIndexTopic } from "~/lib/topic-indexing.server";
import { villagesEnabled } from "~/lib/villages-enabled.server";
import { loadVillageIndexVersions } from "~/lib/village-indexing.server";
import { getRequestUiLocale, negotiateUiLocale, setRequestDocumentLocale } from "./locale.server";

export async function prepareSearchUiLocale(request: Request): Promise<void> {
  if (!indexingOriginFor(request)) return;
  const url = new URL(request.url);
  const principles = /^\/principles(?:\.data)?\/?$/.test(url.pathname);
  const topic = /^\/t\/([1-9]\d*)(?:\.data|\/translations)?\/?$/.exec(url.pathname);
  const village = /^\/v\/([a-z0-9]+(?:-[a-z0-9]+)*)(?:\.data)?\/?$/i.exec(url.pathname);
  if (!principles && !topic && !village) return;
  if (url.searchParams.has("lang") || url.searchParams.has(READING_ONLY_PARAM) || request.headers.get("Accept-Language")?.trim()) return;
  if (village && (!villagesEnabled() || url.searchParams.has(SHARE_LANG_PARAM))) return;
  const enabled = enabledLangs();
  const ui = negotiateUiLocale(request, enabled, getRequestUiLocale(request));
  if (ui.source !== "default") return;
  if (principles) {
    setRequestDocumentLocale(request, "ja");
    return;
  }
  const profile = getSessionCookie(request) ? await getSessionProfile(request) : null;
  if (profile?.displayLang || profile?.readLangs.length) return;
  if (village) {
    const [result] = await loadVillageIndexVersions(await getDb(), { slug: village[1] });
    if (result) setRequestDocumentLocale(request, result.sourceLang);
    return;
  }
  const id = parseIdOrNull(topic?.[1]);
  if (id === null) return;
  const [source] = await (await getDb()).select({ lang: entries.lang, langCode: entries.langCode })
    .from(entries).where(and(eq(entries.id, id), publicIndexTopic()));
  if (!source) return;
  const original = originalLanguageOf(source);
  if (isLang(original) && enabled.includes(original)) setRequestDocumentLocale(request, original);
}
