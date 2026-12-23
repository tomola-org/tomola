import { and, asc, eq, gt, isNotNull, or, sql } from "drizzle-orm";
import type { Db } from "./db/client.server";
import { villages, villageTranslations } from "./db/schema";
import { handleKey } from "./handles";
import type { Lang } from "./languages";
import { textSubstringMatch } from "./member-matching.server";
import { villageName } from "./village-name";
import { villageSourceHash } from "./village-translations.server";
import { activeSharedVillageCondition } from "./villages.server";

type VillageMatch = Pick<typeof villages.$inferSelect, "slug" | "kind" | "name" | "description" | "language"> & { slug: string };
const RESULT_LIMIT = 10;
const CANDIDATE_BATCH_SIZE = 50;

export function parseVillageCursor(token: string) {
  const parts = /^(name|description):([a-z0-9-]+)$/.exec(token);
  return parts ? { rank: parts[1], slug: parts[2] } : null;
}

export async function searchVillages(db: Db, query: string, displayLang: Lang, cursor: ReturnType<typeof parseVillageCursor> = null) {
  const key = handleKey(query);
  if (!key.trim()) return { rows: [], next: null };
  const matches = (text: string | null | undefined) => !!text && handleKey(text).includes(key);
  const names: VillageMatch[] = [];
  const descriptions: VillageMatch[] = [];
  // While paging through names we still need descriptions from the start of
  // the alphabet. Compare slugs using the same collation as ORDER BY.
  const descriptionsOnly = cursor?.rank === "description";
  let after = descriptionsOnly ? cursor.slug : undefined;
  while (names.length <= RESULT_LIMIT && (!descriptionsOnly || descriptions.length <= RESULT_LIMIT)) {
    const found = await db.select({
      village: villages, translation: villageTranslations,
      laterName: cursor ? gt(villages.slug, cursor.slug) : sql<boolean>`true`,
    }).from(villages)
      .leftJoin(villageTranslations, and(eq(villageTranslations.villageId, villages.id), eq(villageTranslations.lang, displayLang), eq(villageTranslations.state, "ready")))
      .where(and(activeSharedVillageCondition(), after === undefined ? undefined : gt(villages.slug, after), or(
        textSubstringMatch(villages.name, query), textSubstringMatch(villages.description, query),
        textSubstringMatch(villageTranslations.name, query), textSubstringMatch(villageTranslations.description, query),
        // Language village names are generated in the interface language, not stored.
        isNotNull(villages.language),
      )))
      .orderBy(asc(villages.slug)).limit(CANDIDATE_BATCH_SIZE);
    for (const { village, translation, laterName } of found) {
      const current = translation?.sourceHash === villageSourceHash(village) ? translation : null;
      const nameMatches = matches(villageName(village)) || matches(current?.name);
      if (nameMatches ? descriptionsOnly || !laterName : !matches(village.description) && !matches(current?.description)) continue;
      const hits = nameMatches ? names : descriptions;
      // Return original texts; the page applies the directory's reader-specific localization.
      if (hits.length <= RESULT_LIMIT) hits.push({ slug: village.slug!, language: village.language, kind: village.kind, name: village.name, description: village.description });
      if (names.length > RESULT_LIMIT) break;
    }
    if (found.length < CANDIDATE_BATCH_SIZE) break;
    after = found.at(-1)!.village.slug!;
  }
  const matchesByRank = [...names, ...descriptions];
  const rows = matchesByRank.slice(0, RESULT_LIMIT);
  const rank = names.length >= RESULT_LIMIT ? "name" : "description";
  return { rows, next: matchesByRank.length > RESULT_LIMIT ? `${rank}:${rows.at(-1)!.slug}` : null };
}
