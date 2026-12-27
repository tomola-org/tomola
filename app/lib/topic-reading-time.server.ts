import { inArray, sql, type SQLWrapper } from "drizzle-orm";
import type { Db } from "./db/client.server";
import { entries, translations } from "./db/schema";
import { LANGS } from "./languages";
import { bodyUnits, countsCharacters, minutesForUnits, READING_BLOCKS, READING_ENTITY, READING_MATHML, READING_TAGS, textUnits } from "./reading.server";

const characterLangs = LANGS.filter(countsCharacters);

// PostgreSQL takes overall greediness from the first quantifier. Match one innermost fold.
const DETAILS = "<details(?: open)??>(?:[^<]|<(?:[^d]|d[^e]|de[^t]))*?</details>";

function renderedUnits(lang: typeof entries.lang | typeof translations.lang, html: SQLWrapper) {
  const blocks = sql`regexp_replace(${html}, ${READING_BLOCKS.source}, ' ', 'g')`;
  const plain = sql`regexp_replace(${blocks}, ${READING_TAGS.source}, '', 'g')`;
  return sql<number>`case when ${inArray(lang, characterLangs)}
    then char_length(regexp_replace(regexp_replace(${plain}, ${READING_ENTITY.source}, 'x', 'gi'), '[[:space:]　]+', '', 'g'))
    else regexp_count(${plain}, '[^[:space:]　]+') end`;
}

// Only cold rows send Markdown. Materialize the intermediate counts so the
// quarter test and the result do not repeat the same regular expressions.
function estimate(lang: typeof entries.lang | typeof translations.lang, html: SQLWrapper, markdown: SQLWrapper) {
  const mathRemoved = sql`regexp_replace(${html}, ${READING_MATHML.source}, '', 'g')`;
  // Link titles, image text, code languages and math errors can hold literal tags in attributes.
  const markup = sql`case when strpos(${html}, '<details') > 0 or strpos(${html}, '<section data-footnotes') > 0
    then regexp_replace(${mathRemoved}, '<(?:a|img|code|span) (?:[^"<>]|"[^"]*")*>', '', 'g') else ${mathRemoved} end`;
  const outside = sql`regexp_replace(regexp_replace(prose, ${DETAILS}, '', 'g'), ${DETAILS}, '', 'g')`;
  return {
    markdown: sql<string | null>`case when ${html} is null then ${markdown} end`,
    units: sql<number>`case when ${html} is not null then (
      with article as materialized (
        select regexp_replace(${markup}, '<section data-footnotes.*?</section>', '', 'g') as prose
      ), counts as materialized (
        select ${renderedUnits(lang, sql`prose`)} as total,
          case when strpos(prose, '<details') > 0 then ${renderedUnits(lang, outside)} end as outside
        from article
      )
      select case when outside * 4 >= total then outside else total end from counts
    ) else 0 end`,
  };
}

// Keep the source estimate cheap. Roll back the outside count only at a
// matching closer, so an unfinished directive remains ordinary text.
function markdownUnits(markdown: string, lang: string): number {
  const folds: { width: number; before: number }[] = [];
  let fence = "";
  let footnote: "text" | "blank" | null = null;
  let outside = 0;
  let total = 0;
  for (const line of markdown.split(/\r\n?|\n/)) {
    const marker = line.trim().replace(/^(?:>[ \t]*|(?:[-+*]|\d{1,9}[.)])[ \t]+)+/, "");
    // Like the renderer, let the outermost fold that this line can close take it.
    const closed = /^:+$/.test(marker) ? folds.findIndex(fold => marker.length >= fold.width) : -1;
    // A container closer takes precedence even inside a fenced code block.
    if (closed >= 0) {
      outside = folds[closed].before;
      folds.length = closed;
      fence = "";
      footnote = null;
    } else {
      if (footnote) {
        if (!line.trim()) { footnote = "blank"; continue; }
        if (footnote === "text" || /^[ \t]/.test(line)) { footnote = "text"; continue; }
        footnote = null;
      }
      if (fence) {
        if (marker.startsWith(fence) && /^(`+|~+)$/.test(marker)) fence = "";
      } else if (/^\[\^[^\]]+\]:/.test(marker)) {
        footnote = "text";
        continue;
      } else {
        fence = /^(`{3,}(?=[^`]*$)|~{3,})/.exec(marker)?.[0] ?? "";
        const opening = /^(:{3,})details(?:\[.*\])?(?:\{open\})?$/.exec(marker);
        // An outer fold of the same or a smaller width always closes first, so skip the inner one.
        if (opening && opening[1].length < (folds.at(-1)?.width ?? Infinity)) folds.push({ width: opening[1].length, before: outside });
      }
    }
    const source = line.replace(/\]\([^()\n]*\)/g, "]");
    const units = textUnits(countsCharacters(lang) ? source.replace(READING_ENTITY, "x") : source, lang);
    total += units;
    if (closed < 0) outside += units;
  }
  return bodyUnits(outside, total);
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
    id: entries.id, lang: entries.lang, ...estimate(entries.lang, entries.html, entries.body),
  }).from(entries).where(inArray(entries.id, sources));
  const versions = db.select({
    id: translations.entryId, lang: translations.lang, ...estimate(translations.lang, translations.html, translations.text),
  }).from(translations).where(inArray(translations.id, translated));
  const rows = await originals.unionAll(versions);
  return new Map(rows.map(row => [row.id, minutesForUnits(row.markdown == null ? row.units : markdownUnits(row.markdown, row.lang), row.lang)]));
}
