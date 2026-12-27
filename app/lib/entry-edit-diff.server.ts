import { historyDiff, type HistoryChange } from "./history-diff.server";

export type EditDiffPart = HistoryChange | { kind: "collapsed"; text: string; count: number };
export type EntryEditDiff = { parts: EditDiffPart[] };

const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });
const sentenceSegmenter = new Intl.Segmenter(undefined, { granularity: "sentence" });
const COARSE_WORK_LIMIT = 250_000;
const LONG_LINE = 4_000;
const WORD_WORK_LIMIT = 250_000;
const COMMON_WORD_RATIO = 0.6;
const CONTEXT_LINES = 2;
const MAX_CONTEXT = 400;
const FALLBACK_CONTEXT = 240;
const MIN_COLLAPSED = 300;
const count = (text: string) => [...text].length;
const urlPattern = /(?<![a-z0-9+.-])(?:[a-z][a-z0-9+.-]*:\/\/|mailto:|tel:)[^\s<>()\[\]"'（）［］｛｝「」『』【】〈〉《》、。，．！？：；]+/giu;

function append(changes: HistoryChange[], kind: HistoryChange["kind"], text: string) {
  if (!text) return;
  const last = changes.at(-1);
  if (last?.kind === kind) last.text += text;
  else changes.push({ kind, text });
}

function coarseUnits(text: string) {
  const units: string[] = [];
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    // A paragraph on a single long line also needs anchors between distant edits.
    if (line.length > LONG_LINE) {
      for (const sentence of sentenceSegmenter.segment(line)) units.push(sentence.segment);
    } else units.push(line);
  }
  return units;
}

type MatchRun = { startA: number; startB: number; length: number; previous?: MatchRun };
type MatchPath = { endA: number; run?: MatchRun };

// Match equal units at their original positions, within a caller's mismatch limit.
function positionalMatches(a: string[], b: string[], start: number, end: number, maxMismatches: number): MatchRun[] | null {
  const matches: MatchRun[] = [];
  let mismatches = 0;
  for (let i = start; i < end;) {
    if (a[i] !== b[i]) {
      if (++mismatches > maxMismatches) return null;
      i++;
      continue;
    }
    const first = i++;
    while (i < end && a[i] === b[i]) i++;
    matches.push({ startA: first, startB: first, length: i - first });
  }
  return matches;
}

// Myers' shortest edit path over the unmatched middle. Each diagonal retains
// its furthest reaching path and shares the preceding runs with other paths.
// Bound both frontier visits and matching steps, even for wholly different text.
function coarseMatches(a: string[], b: string[], start: number, endA: number, endB: number): MatchRun[] | null {
  const n = endA - start, m = endB - start;
  if (!n || !m) return [];
  let work = 0;
  let paths = new Map<number, MatchPath>([[0, { endA: 0 }]]);
  for (let distance = 1; distance <= n + m; distance++) {
    const next = new Map<number, MatchPath>();
    for (let diagonal = -distance; diagonal <= distance; diagonal += 2) {
      if (++work > COARSE_WORK_LIMIT) return null;
      const left = paths.get(diagonal - 1), right = paths.get(diagonal + 1);
      const removal = left && left.endA < n ? left : undefined;
      const addition = right && right.endA - (diagonal + 1) < m ? right : undefined;
      if (!removal && !addition) continue;
      const remove = removal && (!addition || removal.endA >= addition.endA);
      const path = (remove ? removal : addition)!;
      let x = path.endA + (remove ? 1 : 0), y = x - diagonal;
      const startA = x, startB = y;
      while (x < n && y < m && a[start + x] === b[start + y]) {
        if (++work > COARSE_WORK_LIMIT) return null;
        x++; y++;
      }
      const run = x > startA ? { startA: start + startA, startB: start + startB, length: x - startA, previous: path.run } : path.run;
      if (x === n && y === m) {
        if (n === m) {
          // Prefer replacements at their original positions when equally short.
          const positional = positionalMatches(a, b, start, endA, distance / 2);
          if (positional) return positional;
        }
        const matches: MatchRun[] = [];
        for (let match = run; match; match = match.previous) matches.push(match);
        return matches.reverse();
      }
      next.set(diagonal, { endA: x, run });
    }
    paths = next;
  }
  return null;
}

// Whole sentences or lines, with nothing left out. Edits far apart in a long post stay separate changes.
export function sentenceDiff(before: string, after: string): HistoryChange[] {
  const a = coarseUnits(before), b = coarseUnits(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const changes: HistoryChange[] = [];
  append(changes, "same", a.slice(0, start).join(""));
  // When the bounded search cannot finish, keep positional anchors only if at
  // least half of the units in the unmatched middle agree at the same positions.
  const matches = coarseMatches(a, b, start, endA, endB)
    ?? (endA === endB ? positionalMatches(a, b, start, endA, Math.floor((endA - start) / 2)) : null);
  if (matches === null) {
    append(changes, "removed", a.slice(start, endA).join(""));
    append(changes, "added", b.slice(start, endB).join(""));
  } else {
    let posA = start, posB = start;
    const compareGap = (toA: number, toB: number) => {
      const original = a.slice(posA, toA).join(""), edited = b.slice(posB, toB).join("");
      if (!original) append(changes, "added", edited);
      else if (!edited) append(changes, "removed", original);
      else for (const part of historyDiff(original, edited)) append(changes, part.kind, part.text);
    };
    for (const match of matches) {
      compareGap(match.startA, match.startB);
      posA = match.startA + match.length;
      posB = match.startB + match.length;
      append(changes, "same", a.slice(match.startA, posA).join(""));
    }
    compareGap(endA, endB);
  }
  append(changes, "same", a.slice(endA).join(""));
  return changes;
}

function wordUnits(text: string) {
  const tokens: { text: string; words: number; url?: boolean }[] = [];
  const appendWords = (chunk: string) => {
    for (const s of segmenter.segment(chunk)) tokens.push({ text: s.segment, words: s.isWordLike ? count(s.segment) : 0 });
  };
  let start = 0;
  // Keep URL destinations intact, including Markdown links and reference definitions.
  for (const match of text.matchAll(urlPattern)) {
    appendWords(text.slice(start, match.index));
    tokens.push({ text: match[0], words: 1, url: true });
    start = match.index + match[0].length;
  }
  appendWords(text.slice(start));
  return tokens;
}

function urlRanges(text: string) {
  return Array.from(text.matchAll(urlPattern), match => ({ start: match.index, end: match.index + match[0].length }));
}

function urlEdge(ranges: ReturnType<typeof urlRanges>, offset: number, edge: "start" | "end") {
  let lo = 0, hi = ranges.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const range = ranges[mid];
    if (offset <= range.start) hi = mid;
    else if (offset >= range.end) lo = mid + 1;
    else return range[edge];
  }
  return offset;
}

// Sentence boundaries can occur inside URLs (for example, before an uppercase query key).
// Keep the sentence diff, but include any partial URLs beside a change in its word comparison.
function includeWholeUrls(sentences: HistoryChange[], before: string, after: string) {
  const a = urlRanges(before), b = urlRanges(after);
  if (!a.length && !b.length) return sentences;
  const changes: HistoryChange[] = [];
  let posA = 0, posB = 0;
  let startA = 0, startB = 0;
  for (const part of sentences) {
    const length = part.text.length;
    if (part.kind === "same") {
      let start = 0, end = length;
      while (start < end) {
        const next = Math.max(urlEdge(a, posA + start, "end") - posA, urlEdge(b, posB + start, "end") - posB);
        if (next === start) break;
        start = next;
      }
      while (end > start) {
        const next = Math.min(urlEdge(a, posA + end, "start") - posA, urlEdge(b, posB + end, "start") - posB);
        if (next === end) break;
        end = next;
      }
      if (start < end) {
        append(changes, "removed", before.slice(startA, posA + start));
        append(changes, "added", after.slice(startB, posB + start));
        append(changes, "same", part.text.slice(start, end));
        startA = posA + end;
        startB = posB + end;
      }
    }
    if (part.kind !== "added") posA += length;
    if (part.kind !== "removed") posB += length;
  }
  append(changes, "removed", before.slice(startA));
  append(changes, "added", after.slice(startB));
  return changes;
}

function wordDiff(before: string, after: string, budget: { remaining: number }): HistoryChange[] | null {
  if (!budget.remaining) return null;
  const original = wordUnits(before);
  const edited = wordUnits(after);
  let start = 0;
  while (start < original.length && start < edited.length && original[start].text === edited[start].text) start++;
  let endA = original.length, endB = edited.length;
  while (endA > start && endB > start && original[endA - 1].text === edited[endB - 1].text) { endA--; endB--; }
  const a = original.slice(start, endA), b = edited.slice(start, endB);
  const n = a.length, m = b.length;
  const work = (n + 1) * (m + 1);
  if (work > budget.remaining) return null;
  budget.remaining -= work;
  // Prefer matches that preserve meaningful words over isolated punctuation or spaces.
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    dp[i][j] = a[i].text === b[j].text ? dp[i + 1][j + 1] + a[i].words + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  }
  const changes: HistoryChange[] = [];
  const prefix = original.slice(0, start), suffix = original.slice(endA);
  const wordLength = (tokens: typeof original) => tokens.reduce((sum, token) => sum + token.words, 0);
  let common = wordLength(prefix) + wordLength(suffix);
  append(changes, "same", prefix.map(token => token.text).join(""));
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i].text === b[j].text) {
      common += a[i].words;
      append(changes, "same", a[i++].text);
      j++;
    } else if (i < n && (j === m || dp[i + 1][j] >= dp[i][j + 1])) append(changes, "removed", a[i++].text);
    else append(changes, "added", b[j++].text);
  }
  append(changes, "same", suffix.map(token => token.text).join(""));
  const total = Math.max(wordLength(original), wordLength(edited));
  // A URL replacement can have only punctuation in common. Keep that punctuation
  // outside the marks, as with whitespace-only edits that have no common words.
  const urlReplacement = n === 1 && m === 1 && a[0].url && b[0].url;
  return (total > 0 && common >= total * COMMON_WORD_RATIO) || urlReplacement || before.replace(/\s/gu, "") === after.replace(/\s/gu, "") ? changes : null;
}

// Keep two full lines beside each change, including the partial adjacent line. Very long lines get a bounded
// character context instead, without splitting a Unicode code point.
function contextLength(chars: string[], fromEnd: boolean) {
  let lines = 0;
  let boundary = 0;
  for (let i = 0; i < Math.min(chars.length, MAX_CONTEXT); i++) {
    if (chars[fromEnd ? chars.length - 1 - i : i] === "\n") {
      boundary = fromEnd ? i : i + 1;
      if (++lines === CONTEXT_LINES + 1) return boundary;
    }
  }
  return boundary >= FALLBACK_CONTEXT / 2 ? boundary : Math.min(chars.length, FALLBACK_CONTEXT);
}

function fold(text: string, keepStart: boolean, keepEnd: boolean): EditDiffPart[] {
  const chars = [...text];
  const start = keepStart ? contextLength(chars, false) : 0;
  const end = chars.length - (keepEnd ? contextLength(chars, true) : 0);
  if (end - start < MIN_COLLAPSED) return [{ kind: "same", text }];
  const parts: EditDiffPart[] = [];
  if (start) parts.push({ kind: "same", text: chars.slice(0, start).join("") });
  parts.push({ kind: "collapsed", text: chars.slice(start, end).join(""), count: end - start });
  if (end < chars.length) parts.push({ kind: "same", text: chars.slice(end).join("") });
  return parts;
}

export function entryEditDiff(before: string, after: string): EntryEditDiff {
  const sentences = includeWholeUrls(sentenceDiff(before, after), before, after);
  const changes: HistoryChange[] = [];
  const budget = { remaining: WORD_WORK_LIMIT };
  for (let i = 0; i < sentences.length; i++) {
    const change = sentences[i];
    if (change.kind === "removed" && sentences[i + 1]?.kind === "added") {
      const next = sentences[++i];
      for (const part of wordDiff(change.text, next.text, budget) ?? [change, next]) append(changes, part.kind, part.text);
    } else append(changes, change.kind, change.text);
  }
  const parts: EditDiffPart[] = [];
  for (let i = 0; i < changes.length; i++) {
    const change = changes[i];
    if (change.kind === "same") {
      parts.push(...(changes.length === 1 ? [change] : fold(change.text, i > 0, i < changes.length - 1)));
    } else parts.push(change);
  }
  return { parts };
}
