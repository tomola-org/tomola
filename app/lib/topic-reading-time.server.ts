import { inArray, sql, type SQLWrapper } from "drizzle-orm";
import type { Db } from "./db/client.server";
import { entries, translations } from "./db/schema";
import { LANGS } from "./languages";
import { countsCharacters, minutesForUnits, READING_BLOCKS, READING_ENTITY, READING_MATHML, READING_TAGS } from "./reading.server";

const characterLangs = LANGS.filter(countsCharacters);

// Only a count crosses the database connection. No HTML rendering, translation
// requests, or recording a translation view just to show an estimate in a list.
function readingUnits(lang: typeof entries.lang | typeof translations.lang, html: SQLWrapper, markdown: SQLWrapper) {
  // Count rendered text where available. Use the source text for cold render caches.
  // Block boundaries separate words, while inline formatting does not.
  const blocks = sql`regexp_replace(${html}, ${READING_BLOCKS.source}, ' ', 'g')`;
  const visible = sql`regexp_replace(${blocks}, ${READING_MATHML.source}, '', 'g')`;
  const fallback = sql`regexp_replace(${markdown}, ${String.raw`\]\([^()\n]*\)`}, ']', 'g')`;
  const plain = sql`coalesce(regexp_replace(${visible}, ${READING_TAGS.source}, '', 'g'), ${fallback})`;
  return sql<number>`case when ${inArray(lang, characterLangs)}
    then char_length(regexp_replace(regexp_replace(${plain}, ${READING_ENTITY.source}, 'x', 'gi'), '[[:space:]　]+', '', 'g'))
    else regexp_count(${plain}, '[^[:space:]　]+') end`;
}

export async function loadReadingMinutes(db: Db, topics: readonly { id: number; translationId?: number }[]) {
  if (!topics.length) return new Map<number, number>();
  const sources: number[] = [];
  const translated: number[] = [];
  for (const topic of topics) {
    if (topic.translationId == null) sources.push(topic.id);
    else translated.push(topic.translationId);
  }
  const originals = db.select({
    id: entries.id, lang: entries.lang, units: readingUnits(entries.lang, entries.html, entries.body),
  }).from(entries).where(inArray(entries.id, sources));
  const versions = db.select({
    id: translations.entryId, lang: translations.lang, units: readingUnits(translations.lang, translations.html, translations.text),
  }).from(translations).where(inArray(translations.id, translated));
  const rows = await originals.unionAll(versions);
  return new Map(rows.map(row => [row.id, minutesForUnits(row.units, row.lang)]));
}
