import { and, asc, eq, exists, gt, inArray, isNull, ne } from "drizzle-orm";
import type { Db } from "~/lib/db/client.server";
import { entries, villages, villageTranslations } from "~/lib/db/schema";
import { enabledLangs, previewLangs } from "~/lib/enabled-langs.server";
import { isLang, type Lang } from "~/lib/languages";
import { publicIndexTopic } from "~/lib/topic-indexing.server";
import { villagesEnabled } from "~/lib/villages-enabled.server";
import { activeSharedVillageCondition } from "~/lib/villages.server";
import { villageSourceHash } from "~/lib/village-translations.server";

type Edition = { lang: Lang; name: string; description: string };
type VillageEditions = { slug: string; sourceLang: Lang; versions: Edition[] };

export const VILLAGE_INDEX_BATCH = 500;

export async function loadVillageIndexVersions(db: Db, scope: { slug: string } | { afterSlug: string }): Promise<VillageEditions[]> {
  if (!villagesEnabled()) return [];
  const enabled = enabledLangs();
  const preview = previewLangs();
  const targets = enabled.filter(lang => !preview.includes(lang));
  const candidates = db.select({ id: villages.id, slug: villages.slug, sourceLang: villages.sourceLang,
    language: villages.language, name: villages.name, description: villages.description }).from(villages).where(and(
    activeSharedVillageCondition(), isNull(villages.language), inArray(villages.sourceLang, enabled),
    "slug" in scope ? eq(villages.slug, scope.slug.toLowerCase()) : gt(villages.slug, scope.afterSlug),
    exists(db.select({ id: entries.id }).from(entries).where(and(eq(entries.villageId, villages.id), publicIndexTopic()))),
  )).orderBy(asc(villages.slug)).limit(VILLAGE_INDEX_BATCH).as("candidates");
  const rows = await db.select({
    village: { slug: candidates.slug, sourceLang: candidates.sourceLang, language: candidates.language, name: candidates.name, description: candidates.description },
    translation: { lang: villageTranslations.lang, sourceHash: villageTranslations.sourceHash, name: villageTranslations.name, description: villageTranslations.description },
  }).from(candidates).leftJoin(villageTranslations, and(
    eq(villageTranslations.villageId, candidates.id), eq(villageTranslations.state, "ready"),
    ne(villageTranslations.lang, candidates.sourceLang), inArray(villageTranslations.lang, targets),
  )).orderBy(asc(candidates.slug), asc(villageTranslations.lang));

  const editions = new Map<string, VillageEditions>();
  for (const { village, translation } of rows) {
    const { slug, sourceLang, name, description } = village;
    if (!slug || !isLang(sourceLang)) continue;
    let item = editions.get(slug);
    if (!item) {
      item = { slug, sourceLang, versions: [{ lang: sourceLang, name, description }] };
      editions.set(slug, item);
    }
    if (!translation || !isLang(translation.lang) || translation.sourceHash !== villageSourceHash(village)) continue;
    // A part stored as null came back unchanged; the page shows its original.
    item.versions.push({ lang: translation.lang, name: translation.name ?? name, description: translation.description ?? description });
  }
  return [...editions.values()];
}
