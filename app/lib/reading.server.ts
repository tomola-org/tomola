import type { EntryDisplay } from "~/lib/entry-display.server";
import { MIN_READING_MINUTES, type ReadingInfo, type ReadingVersions } from "~/lib/reading";

// These patterns are also used by the list's PostgreSQL projection.
export const READING_MATHML = /<span class="katex-mathml">.*?<\/math><\/span>/gs;
export const READING_BLOCKS = /<\/?(?:p|h[1-6]|li|pre|blockquote|tr|td|th|br|section)(?=[\s>])[^>]*>/g;
export const READING_TAGS = /<[^>]*>/g;
export const READING_ENTITY = /&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi;

// Read only our serialized, sanitized body HTML. React escapes the extracted text
// when it displays the table of contents; it is never inserted as HTML.
function textOf(html: string): string {
  return html
    .replace(READING_MATHML, "")
    .replace(READING_TAGS, "")
    .replace(READING_ENTITY, (_, entity: string) => {
      if (entity[0] === "#") {
        const point = entity[1].toLowerCase() === "x" ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
        return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : "";
      }
      return ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" } as Record<string, string>)[entity.toLowerCase()];
    });
}

// The serializer quotes attribute values but leaves "<" and ">" literal inside them, so a regex that
// treats every "<h2" as a tag start rescans the rest of the tag for each one (quadratic on a hostile
// link title). This walks the tags once instead, skipping quoted values, in time linear in the input.
const TAG_START = /<\/?[a-z]/iy;
const HEADING_TAG = /^<(\/?)(h[23])(?![\w:-])/;
const ATTRIBUTE = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|[^\s"'<>]*))?/g;
const HEADING_ID = /^[a-z0-9-]+h-\d+$/;

// Index just past the ">" that ends the tag opening at `from`, or -1 when it is not closed.
function tagEnd(html: string, from: number): number {
  let quote = "";
  for (let i = from + 1; i < html.length; i++) {
    const char = html[i];
    if (quote) {
      if (char === quote) quote = "";
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === ">") {
      return i + 1;
    }
  }
  return -1;
}

function headingId(tag: string): string | null {
  for (const attribute of tag.matchAll(ATTRIBUTE)) {
    if (attribute[1] === "id") return attribute[2] !== undefined && HEADING_ID.test(attribute[2]) ? attribute[2] : null;
  }
  return null;
}

// Figures gain links and notes when a page is displayed. The wrapper holds only the image and those additions.
const FIGURE_WRAPPER = /^<span(?:\s+[\w-]+="[^"]*")*\s+data-(?:motion|translated)-figure(?=[\s>])/;

// Folds can count as body text; footnotes and figure additions never do.
type OptionalBlock = { start: number; end: number; fold: boolean };

function scanReadingHtml(html: string) {
  const headings: ReadingInfo["headings"] = [];
  const blocks: OptionalBlock[] = [];
  let open: { id: string; name: string; contentStart: number } | null = null;
  let position = 0;
  let detailsDepth = 0;
  let detailsStart = 0;
  let noteStart = -1;
  let figureDepth = 0;
  let figureStart = 0;
  while ((position = html.indexOf("<", position)) !== -1) {
    // A "<" that does not start a tag name is plain text; it must not open a quote scan.
    TAG_START.lastIndex = position;
    if (!TAG_START.test(html)) {
      position += 1;
      continue;
    }
    const end = tagEnd(html, position);
    if (end < 0) break;
    const tag = html.slice(position, end);
    if (tag.startsWith("<section data-footnotes")) noteStart = position;
    else if (tag === "</section>" && noteStart >= 0) {
      blocks.push({ start: noteStart, end, fold: false });
      noteStart = -1;
    }
    if (tag === "<details>" || tag === "<details open>") {
      if (detailsDepth++ === 0) detailsStart = position;
    } else if (tag === "</details>" && detailsDepth > 0) {
      // Only completed outer folds count, and a footnote already covers any folds inside it.
      if (--detailsDepth === 0 && noteStart < 0) blocks.push({ start: detailsStart, end, fold: true });
    }
    if (figureDepth ? /^<span[\s>]/.test(tag) : FIGURE_WRAPPER.test(tag)) {
      if (figureDepth++ === 0) figureStart = position;
    } else if (tag === "</span>" && figureDepth > 0 && --figureDepth === 0) {
      blocks.push({ start: figureStart, end, fold: false });
    }
    const heading = HEADING_TAG.exec(tag);
    if (heading && detailsDepth === 0) {
      if (open && heading[1] && heading[2] === open.name) {
        headings.push({ id: open.id, depth: Number(open.name[1]) as 2 | 3, text: textOf(html.slice(open.contentStart, position)).replace(/\s+/g, " ").trim() });
        open = null;
      } else if (!open && !heading[1]) {
        const id = headingId(tag);
        if (id) open = { id, name: heading[2], contentStart: end };
      }
    }
    position = end;
  }
  return { headings, blocks };
}

export function countsCharacters(lang: string): boolean {
  return /^(?:ja|zh|ko)(?:-|$)/i.test(lang);
}

export function minutesForUnits(units: number, lang: string): number {
  return Math.ceil(units / (countsCharacters(lang) ? 500 : 220));
}

export function textUnits(text: string, lang: string): number {
  return countsCharacters(lang) ? Array.from(text.replace(/\s/g, "")).length : (text.match(/\S+/g)?.length ?? 0);
}

export function bodyUnits(outside: number, withDetails: number): number {
  // Some articles put almost all of their prose inside folds.
  return outside * 4 < withDetails ? withDetails : outside;
}

function readingUnits(html: string, lang: string, blocks: OptionalBlock[]) {
  // Keep the full estimate's inline word boundaries and block separators.
  const count = (source: string) => textUnits(textOf(source.replace(READING_BLOCKS, " ")).trim(), lang);
  const full = count(html);
  if (!blocks.length) return { full, body: full };
  const excluding = (skipped: OptionalBlock[]) => {
    let from = 0;
    const parts = [];
    for (const { start, end } of [...skipped].sort((a, b) => a.start - b.start)) {
      if (start < from) continue; // Already inside a skipped block.
      parts.push(html.slice(from, start));
      from = end;
    }
    return count(parts.join("") + html.slice(from));
  };
  const outside = excluding(blocks);
  const extras = blocks.filter(block => !block.fold);
  if (extras.length === blocks.length) return { full, body: outside };
  return { full, body: bodyUnits(outside, extras.length ? excluding(extras) : full) };
}

export function readingInfo(html: string, lang: string): ReadingInfo {
  const { headings, blocks } = scanReadingHtml(html);
  const { body, full } = readingUnits(html, lang, blocks);
  const minutes = minutesForUnits(body, lang);
  const fullMinutes = minutesForUnits(full, lang);
  const difference = fullMinutes - minutes;
  // An article that is only a figure has no main text to compare with.
  return minutes > 0 && difference >= MIN_READING_MINUTES && difference * 10 >= fullMinutes
    ? { headings, minutes, fullMinutes } : { headings, minutes };
}

export function readingVersions(html: string, lang: string, display: EntryDisplay): ReadingVersions {
  const tr = display.translation;
  return {
    original: readingInfo(html, lang),
    translation: tr ? readingInfo(tr.html, tr.lang) : null,
    older: tr?.older?.html != null ? readingInfo(tr.older.html, tr.lang) : null,
  };
}
