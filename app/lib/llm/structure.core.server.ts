import katex, { type KatexOptions } from "katex";
import { createMarkdownProcessor } from "~/lib/markdown-parser.core.server";
import { FLAG_LINK_MISMATCH, FLAG_QUALITY_MISMATCH, FLAG_STRUCTURE_MISMATCH } from "./flags";
import { mixedScriptTarget } from "./mixed-script";
import { chatParts } from "../village-chat";
import { sameDetailsBoundaries, sameDetailsOpen } from "../markdown-details";
import { unmatchedMath } from "./math-preservation.core.server";

// Translation structure checks: compare code-block counts and parsed math, and ensure fenced/inline code contents are character-for-character identical in the same order,
// including comments/docstrings; require translation absolute-link URLs and image src values to be a subset of
// the original. Ignore anchors (#見出し) and relative link paths.
// Cheap detection of omitted/added code or math, translated code content, and changed/added links; does not validate semantic correctness.

// One inspection asks for the same source and translation several times, so keep the last few results.
const PROSE_CACHE_ENTRIES = 4;
const proseCache = new Map<string, string>();

// Prose only: remove code, math and URLs. Language detection additionally omits
// quoted speech, including lazy continuations; translation checks still inspect it.
export function proseOf(md: string, excludeQuotes = false): string {
  const key = (excludeQuotes ? "1" : "0") + md;
  const saved = proseCache.get(key);
  if (saved !== undefined) return saved;
  let text = md.replace(/\r\n/g, "\n");
  // Parse again only after a step has removed something.
  let tree: MdNode | undefined;
  const strip = (type: string) => {
    const rest = stripNodes(text, type, tree ??= parseTree(text));
    if (rest !== text) { text = rest; tree = undefined; }
  };
  if (excludeQuotes) strip("blockquote");
  const unfenced = stripFencedCode(text).rest;
  if (unfenced !== text) { text = unfenced; tree = undefined; }
  strip("inlineCode");
  strip("math");
  strip("inlineMath");
  const prose = stripProseUrls(text);
  if (proseCache.size >= PROSE_CACHE_ENTRIES) proseCache.delete(proseCache.keys().next().value!);
  proseCache.set(key, prose);
  return prose;
}

// Keep unspaced Japanese or Chinese prose immediately following a bare URL.
const stripProseUrls = (text: string) => text.replace(/https?:\/\/[^\s\u0080-\uffff]+|www\.[^\s\u0080-\uffff]+/g, "");
const proseLength = (text: string) => [...text.replace(/\s/g, "")].length;

export type StructureCounts = {
  codeBlocks: number;
  // Parsed math nodes, matching the renderer; literal currency dollars are not delimiters.
  displayMath: number;
  inlineMath: number;
};

const FENCE_OPEN = /^[ \t>]*(`{3,}|~{3,})(.*)$/;

// Remove fenced code blocks, returning their count and remaining prose. An unclosed fence makes the rest code.
function stripFencedCode(md: string): { rest: string; blocks: number } {
  const lines = md.split("\n");
  const kept: string[] = [];
  let blocks = 0;
  let fence: { char: string; length: number } | null = null;
  for (const line of lines) {
    if (fence) {
      const close = /^[ \t>]*(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) fence = null;
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    // Backtick-fence info strings cannot contain backticks; otherwise this is inline code.
    if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
      fence = { char: open[1][0], length: open[1].length };
      blocks++;
      continue;
    }
    kept.push(line);
  }
  return { rest: kept.join("\n"), blocks };
}

export function countStructure(md: string): StructureCounts {
  const source = md.replace(/\r\n/g, "\n");
  const { blocks } = stripFencedCode(source);
  let displayMath = 0, inlineMath = 0;
  const walk = (node: MdNode) => {
    if (node.type === "math") displayMath++;
    else if (node.type === "inlineMath") inlineMath++;
    node.children?.forEach(walk);
  };
  walk(markdown.parse(source) as unknown as MdNode);
  return { codeBlocks: blocks, displayMath, inlineMath };
}

const markdown = createMarkdownProcessor();

type MdNode = {
  type: string;
  url?: string | null;
  alt?: string | null;
  identifier?: string;
  // Contents of code/inlineCode. lang/meta are the fence info string: python and title="x" in ```python title="x".
  value?: string;
  lang?: string | null;
  meta?: string | null;
  position?: { start: { offset?: number }; end: { offset?: number } };
  children?: MdNode[];
};

// A translation must not introduce math when the source contains none. Escape
// literal dollars before inspection and storage, preserving every code span.
export function normalizeTranslationDollars(source: string, translated: string): string {
  if (!translated.includes("$")) return translated;
  const math = countStructure(source);
  if (math.displayMath || math.inlineMath) return translated;
  const spans: Array<{ start: number; end: number; text: string }> = [];
  const walk = (node: MdNode) => {
    const start = node.position?.start.offset, end = node.position?.end.offset;
    if (node.type === "code" || node.type === "inlineCode") {
      if (start !== undefined && end !== undefined) spans.push({ start, end, text: translated.slice(start, end) });
      return;
    }
    if (node.type === "link" && start !== undefined && end !== undefined) {
      const raw = translated.slice(start, end);
      if (!raw.startsWith("[") && raw.includes("$")) {
        const angle = raw.startsWith("<"), label = angle ? raw.slice(1, -1) : trimBareUrl(raw);
        const link = (markdown.parse(angle ? raw : label) as unknown as MdNode).children?.[0]?.children?.find(child => child.type === "link");
        if (link?.url) {
          // Backslash dollars in bare/autolink URLs would change the address.
          // Explicit Markdown destinations decode those escapes, preserving it.
          const escapedLabel = label.replace(/[\\[\]$]/g, "\\$&");
          const escapedUrl = link.url.replace(/[\\<>$]/g, "\\$&");
          spans.push({ start, end: angle ? end : start + label.length, text: `[${escapedLabel}](<${escapedUrl}>)` });
          return;
        }
      }
    }
    node.children?.forEach(walk);
  };
  // Mask dollars at the same offsets so accidental math cannot swallow inline
  // code that occurs between two amounts. Code syntax itself stays unchanged.
  walk(markdown.parse(translated.replace(/\$/g, "x")) as unknown as MdNode);
  const out: string[] = [];
  let nextSpan = 0, backslashes = 0;
  for (let i = 0; i < translated.length; i++) {
    if (spans[nextSpan]?.start === i) {
      out.push(spans[nextSpan].text);
      i = spans[nextSpan++].end - 1;
      backslashes = 0;
      continue;
    }
    const char = translated[i];
    if (char === "$" && backslashes % 2 === 0) out.push("\\");
    out.push(char);
    backslashes = char === "\\" ? backslashes + 1 : 0;
  }
  return out.join("");
}

const parseTree = (source: string) => markdown.parse(source) as unknown as MdNode;

// Use Markdown positions rather than a backtracking delimiter regex. Unmatched
// backtick runs in a member's post must not block the web/worker event loop.
function stripNodes(source: string, type: string, tree = parseTree(source)): string {
  const parts: string[] = [];
  let cursor = 0;
  const walk = (node: MdNode) => {
    if (node.type === type) {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start !== undefined && end !== undefined) {
        parts.push(source.slice(cursor, start));
        cursor = end;
      }
    } else node.children?.forEach(walk);
  };
  walk(tree);
  parts.push(source.slice(cursor));
  return parts.join("");
}

// URL with scheme (http, https, mailto, javascript, etc.) or scheme-relative `//host/path`.
const ABSOLUTE_URL = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

// Normalize for comparison: parse into href when possible (lowercase scheme/host, omit default port), remove fragments (#…),
// lowercase everything and remove the trailing /. Ignore capitalization, trailing slash and translated-fragment differences.
function normalizeUrl(raw: string): string {
  let url = raw.trim();
  if (url.startsWith("//")) url = `https:${url}`;
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    url = parsed.href;
  } catch {
    // Leave values that cannot be parsed as URLs unchanged, such as relative image destinations.
  }
  return url.toLowerCase().replace(/\/+$/, "");
}

// GFM bare autolinks (neither `[…](…)` nor `<…>`) absorb Japanese/Chinese characters and full-width punctuation such as `を参照。` or `）`.
// Before comparing, truncate before the first non-ASCII character (full-width punctuation, CJK, Thai, etc.), identically for source and translation.
// Explicit destinations (`[x](https://例え.jp/a)`, `<https://…>`) have clear boundaries and are not truncated.
const NON_ASCII_TAIL = /[^\x00-\x7f][\s\S]*$/;

// After truncation, strip trailing ASCII punctuation and closing `)` without a matching `(` (`)` in `(https://…)を参照`), matching GFM treatment of ASCII prose.
export function trimBareUrl(raw: string, visit?: () => void): string {
  let url = raw.replace(NON_ASCII_TAIL, "");
  let balance = 0;
  for (const char of url) {
    visit?.();
    if (char === ")") balance++;
    else if (char === "(") balance--;
  }
  let end = url.length;
  while (end > 0) {
    visit?.();
    const last = url[end - 1];
    if (".,:;!?*_~'\"".includes(last)) end--;
    else if (last === ")" && balance > 0) { end--; balance--; }
    else break;
  }
  return url.slice(0, end);
}

function linkDefinitions(tree: MdNode): Map<string, string> {
  const definitions = new Map<string, string>();
  const collect = (node: MdNode): void => {
    if (node.type === "definition" && node.identifier && node.url && !definitions.has(node.identifier.toUpperCase())) definitions.set(node.identifier.toUpperCase(), node.url);
    node.children?.forEach(collect);
  };
  collect(tree);
  return definitions;
}

// Destinations to compare in Markdown: scheme-bearing absolute URLs from links, reference definitions and autolinks (including bare URLs such as `www.`),
// plus image src values, whether absolute or relative. Pure `#見出し` anchors and relative link paths may harmlessly change during heading translation,
// so ignore them. Ignore code content too.
export function extractLinks(md: string): Set<string> {
  const out = new Set<string>();
  const source = md.replace(/\r\n/g, "\n");
  const tree = markdown.parse(source) as unknown as MdNode;
  const definitions = linkDefinitions(tree);
  const walk = (node: MdNode) => {
    if (node.type === "imageReference" && node.identifier) {
      const target = definitions.get(node.identifier.toUpperCase());
      if (target?.trim()) out.add(normalizeUrl(target));
    }
    if (node.url) {
      let url = node.url;
      if (node.type === "link") {
        const first = node.position?.start.offset === undefined ? "" : source[node.position.start.offset];
        // Bare URLs (not starting with [ or <) truncate before non-ASCII characters.
        if (first !== "[" && first !== "<") url = trimBareUrl(url);
      }
      if (node.type === "image" || ((node.type === "link" || node.type === "definition") && ABSOLUTE_URL.test(url.trim()))) {
        if (url.trim() !== "") out.add(normalizeUrl(url));
      }
    }
    node.children?.forEach(walk);
  };
  walk(tree);
  return out;
}

export type CodeContent = {
  // Per fenced code block: the info string and the content (what Markdown makes of it: without the fences and the indentation of the fence).
  fenced: string[];
  // Per inline code span: the content.
  inline: string[];
};

// Invisible differences in a fenced block do not count: trailing whitespace on a line and trailing blank lines (models strip them, and a renderer does not show them).
const normalizeBlock = (value: string) =>
  value
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""))
    .join("\n")
    .replace(/\n+$/, "");

// Collect the code content, in document order, from the Markdown syntax tree. An indented code block (no fence) is not collected: its edge against the
// surrounding text moves with the indentation.
export function extractCode(md: string): CodeContent {
  const source = md.replace(/\r\n/g, "\n");
  const out: CodeContent = { fenced: [], inline: [] };
  const walk = (node: MdNode) => {
    if (node.type === "code") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      const raw = start === undefined ? "" : source.slice(start, end);
      if (/^\s*(?:`{3,}|~{3,})/.test(raw)) out.fenced.push(`${[node.lang ?? "", node.meta ?? ""].join(" ").trim()}\n${normalizeBlock(node.value ?? "")}`);
    } else if (node.type === "inlineCode") {
      out.inline.push(node.value ?? "");
    }
    node.children?.forEach(walk);
  };
  walk(markdown.parse(source) as unknown as MdNode);
  return out;
}

// Positions (1-based, in source order) of the source's code spans that the translation does not have, comparing as a multiset: inline code may move when the word order
// of the target language asks for it ("Pass `--seed` to `translations:compare`" becomes "`translations:compare` に `--seed` を渡す"), but every span must be there,
// unchanged, as many times as in the source. The spans themselves are not quoted: the result goes into a prompt note, and the source is untrusted text.
function missingInline(source: readonly string[], translated: readonly string[]): number[] {
  const available = new Map<string, number>();
  for (const code of translated) available.set(code, (available.get(code) ?? 0) + 1);
  const missing: number[] = [];
  source.forEach((code, i) => {
    const left = available.get(code) ?? 0;
    if (left > 0) available.set(code, left - 1);
    else missing.push(i + 1);
  });
  return missing;
}

// Fenced blocks are compared in order, and inline code spans as a multiset.
// Report count and content differences separately so the retry note can say which changed.
// Skip fenced blocks for titles or when the caller already reports a fenced block count difference.
export function codeContentMismatches(source: string, translated: string, opts: { skipFenced?: boolean } = {}): string[] {
  return checkCodeContent(extractCode(source), extractCode(translated), opts).mismatches;
}

function checkCodeContent(a: CodeContent, b: CodeContent, opts: { skipFenced?: boolean }) {
  const out: string[] = [];
  let countMismatch = false, contentChanged = false;
  if (!opts.skipFenced) {
    if (a.fenced.length !== b.fenced.length) { countMismatch = true; out.push(`code block count differs: ${a.fenced.length} -> ${b.fenced.length}`); }
    else {
      const changed = a.fenced.flatMap((value, i) => (value === b.fenced[i] ? [] : [i + 1]));
      if (changed.length > 0) { contentChanged = true; out.push(`code block content changed (#${changed.join(", #")}): copy code exactly, comments and strings inside it included`); }
    }
  }
  if (a.inline.length !== b.inline.length) { countMismatch = true; out.push(`inline code count differs: ${a.inline.length} -> ${b.inline.length}: keep every inline code span of the source, and add none`); }
  else {
    const missing = missingInline(a.inline, b.inline);
    if (missing.length > 0) { contentChanged = true; out.push(`inline code content changed (source span #${missing.join(", #")} is not in the translation as written): copy inline code exactly; it may move to fit the word order`); }
  }
  return { mismatches: out, countMismatch, contentChanged };
}

// Wide ratio bounds flag gross omissions or additions. Section ratios and
// list item and paragraph count differences are warnings. The minimum applies
// to ratios. A section with any source prose must retain some prose in translation.
export const TRANSLATION_QUALITY_LIMITS = {
  minProseChars: 160,
  ratios: { compactToSpaced: [0.35, 5], spacedToCompact: [0.12, 2.5], other: [0.2, 4.5] },
  paragraphToleranceFrom: 6,
  paragraphTolerance: 1,
} as const;

function mathParts(tree: MdNode, source: string) {
  const display: string[] = [], inline: { value: string; multiDollar: boolean }[] = [];
  const walk = (node: MdNode) => {
    if (node.type === "math" || node.type === "inlineMath") {
      const value = (node.value ?? "").replace(/\r\n/g, "\n");
      const start = node.position?.start.offset;
      const multiDollar = start !== undefined && source.startsWith("$$", start);
      if (node.type === "math") display.push(value);
      else inline.push({ value, multiDollar });
    }
    node.children?.forEach(walk);
  };
  walk(tree);
  return { display, inline };
}

function qualityParts(source: string) {
  let tree = markdown.parse(source) as unknown as MdNode;
  // Normalize list markers only in prose text nodes. Never rewrite code, math,
  // HTML or inline markup while deciding whether a middle dot starts a list.
  const markers: number[] = [];
  const collect = (node: MdNode) => {
    if (node.type === "text") {
      const start = node.position?.start.offset, end = node.position?.end.offset;
      if (start !== undefined && end !== undefined) {
        const raw = source.slice(start, end);
        for (const match of raw.matchAll(/(^|\n)([ \t]{0,3})・/g)) {
          const offset = start + match.index + match[1].length + match[2].length;
          const lineStart = source.lastIndexOf("\n", offset - 1) + 1;
          const lineEnd = source.indexOf("\n", offset + 1);
          if (/^[ \t]{0,3}$/.test(source.slice(lineStart, offset)) && source.slice(offset + 1, lineEnd < 0 ? undefined : lineEnd).trim()) markers.push(offset);
        }
      }
    } else node.children?.forEach(collect);
  };
  collect(tree);
  if (markers.length) {
    const parts: string[] = []; let cursor = 0;
    for (const offset of markers) { parts.push(source.slice(cursor, offset), "- "); cursor = offset + 1; }
    parts.push(source.slice(cursor));
    source = parts.join("");
    tree = markdown.parse(source) as unknown as MdNode;
  }
  const counts = { heading: 0, listItem: 0, table: 0, paragraph: 0 };
  const walk = (node: MdNode) => {
    if (node.type in counts) counts[node.type as keyof typeof counts]++;
    node.children?.forEach(walk);
  };
  walk(tree);
  return { counts, math: mathParts(tree, source), tree, source };
}

const SYMBOL_LETTER = String.raw`[\p{L}&&[\p{Script=Latin}\p{Script=Greek}]]`;
// Japanese prose can adjoin a variable without a space. Treat letters in
// other scripts, combining marks, digits and underscores as part of a word.
const PROSE_WORD_CHAR = String.raw`[[\p{L}\p{M}\p{N}\p{Pc}]--[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}]]`;
const PROSE_SYMBOL = new RegExp(String.raw`(?<!${PROSE_WORD_CHAR})${SYMBOL_LETTER}(?:_(?:\{[A-Za-z0-9]{1,2}\}|[A-Za-z0-9]{1,2}))?(?!${PROSE_WORD_CHAR})`, "gv");
const SHORT_SUBSCRIPT = String.raw`(?:_(?:\{[A-Za-z0-9]{1,2}\}|[A-Za-z0-9]))?`;
const INLINE_SYMBOL = new RegExp(`^${SYMBOL_LETTER}${SHORT_SUBSCRIPT}$`, "v");
const TEX_COMMAND = String.raw`\\[A-Za-z]+`;
const SYMBOL_ATOM = `(?:${SYMBOL_LETTER}|${TEX_COMMAND})`;
const DECORATED = String.raw`${TEX_COMMAND}\s*(?:\{${SYMBOL_ATOM}\}|${SYMBOL_ATOM})`;
const INDEX_LABEL = String.raw`(?:[A-Za-z0-9]+|${TEX_COMMAND}(?:\{[A-Za-z0-9]+\})?)`;
const REPEATED_SYMBOL = new RegExp(String.raw`^(${SYMBOL_ATOM}|${DECORATED})(?:_(?:\{(${INDEX_LABEL})\}|([A-Za-z0-9]|${TEX_COMMAND})))?$`, "v");

// TeX syntax alone cannot distinguish \bar\rho from the product \alpha\rho.
// Ask the renderer about just the single atom or decoration matched above.
// KaTeX exposes its parse tree separately from its public rendering types.
type TexNode = { type: string; symbol?: boolean; mclass?: string; base?: TexNode; body?: TexNode | TexNode[] };
const { __parse: parseTex } = katex as typeof katex & { __parse(input: string, options: KatexOptions): TexNode[] };
function symbolNode(node: TexNode): boolean {
  // Unknown control words render as colored text. Keep exact standalone
  // commands eligible without maintaining a vocabulary of symbol names.
  if (node.type === "mathord" || node.type === "textord" || node.type === "color") return true;
  if (node.type === "accent" && node.base) return symbolNode(node.base);
  if (node.type !== "font" && node.type !== "overline" && node.type !== "underline" &&
      node.type !== "ordgroup" && node.mclass !== "mord") return false;
  const children = Array.isArray(node.body) ? node.body : [node.body];
  return children.length === 1 && !!children[0] && symbolNode(children[0]);
}
function symbolPart(value: string, subscript: boolean): boolean {
  if (!value.startsWith("\\")) return true;
  let nodes: TexNode[];
  try {
    nodes = parseTex(value, { throwOnError: false, strict: "ignore" });
  } catch {
    return false;
  }
  if (nodes.length !== 1) return false;
  const node = nodes[0];
  return symbolNode(node) || subscript && (node.type === "text" || node.type === "op" && !node.symbol);
}
function repeatableSymbol(value: string): boolean {
  const match = REPEATED_SYMBOL.exec(value);
  if (!match || !symbolPart(match[1], false)) return false;
  const label = match[2] ?? match[3];
  // The grammar has already checked the label. Only its formatting command
  // matters here, so avoid building a parse node for every letter of a word.
  return !label || symbolPart(label.replace(/\{[A-Za-z0-9]+\}$/, "{x}"), true);
}

const symbolKey = (symbol: string) => symbol.replace(/[{}]/g, "");
const INLINE_PROSE_CONTAINERS = new Set(["emphasis", "strong", "delete", "linkReference"]);

function inlineProse(tree: MdNode, source: string, skipFootnotes = false): string {
  const parts: string[] = [];
  const walk = (node: MdNode) => {
    if (node.type === "text") {
      parts.push(node.value ?? "");
      return;
    }
    const start = node.position?.start.offset;
    const explicitLink = node.type === "link" && start !== undefined && source[start] === "[";
    const inline = explicitLink || INLINE_PROSE_CONTAINERS.has(node.type);
    // Keep adjacent letters together across inline styling. Code, math and
    // autolinks do not supply prose, and separate blocks cannot form one word.
    if (!inline) parts.push(" ");
    if ((node.type !== "link" || explicitLink) && !(skipFootnotes && node.type === "footnoteDefinition")) node.children?.forEach(walk);
    if (!inline) parts.push(" ");
  };
  walk(tree);
  return parts.join("");
}

function proseSymbols({ tree, source }: Pick<ReturnType<typeof qualityParts>, "tree" | "source">): Set<string> {
  return new Set(Array.from(inlineProse(tree, source).matchAll(PROSE_SYMBOL), ([symbol]) => symbolKey(symbol)));
}

const CJK_LETTER = new RegExp(String.raw`[\p{L}&&[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}]]`, "v");
function mixedWords(script: "Latin" | "Hangul") {
  const target = new RegExp(String.raw`[\p{L}&&\p{sc=${script}}]`, "v");
  return { target, words: new RegExp(String.raw`[${CJK_LETTER.source}${target.source}\p{M}]+`, "gv") };
}
const LATIN_WORDS = mixedWords("Latin");
const KOREAN_WORDS = mixedWords("Hangul");

function mixedScriptProse(text: string, skipFootnotes: boolean): string {
  return inlineProse(markdown.parse(text) as unknown as MdNode, text, skipFootnotes)
    .normalize("NFKC").replace(/(?:https?:\/\/|www\.)[^\s]+/gi, " ");
}

// Match a whole connected word before testing its scripts. Searching for a
// suffix from every possible starting letter would rescan long single-script runs.
export function* mixedScriptMatches(source: string, translated: string, from: string, to: string) {
  const targetScript = mixedScriptTarget(from, to);
  if (!targetScript || !CJK_LETTER.test(translated.normalize("NFKC"))) return;
  const scripts = targetScript === "Hangul" ? KOREAN_WORDS : LATIN_WORDS;
  const prose = mixedScriptProse(translated, true);
  let sourceProse: string | undefined;
  const preserved = new Set<string>();
  for (const { 0: word, index } of prose.matchAll(scripts.words)) {
    const original = word.search(CJK_LETTER), target = word.search(scripts.target);
    if (original < 0 || target < 0 || preserved.has(word)) continue;
    // A name from a source footnote can appear in the translated body.
    sourceProse ??= mixedScriptProse(source, false);
    if (sourceProse.includes(word)) {
      preserved.add(word);
      continue;
    }
    yield { prose, index: index + Math.max(original, target) };
  }
}

function mathMismatch(a: ReturnType<typeof qualityParts>, b: ReturnType<typeof qualityParts>, to?: string): string | undefined {
  const display = unmatchedMath(a.math.display, b.math.display, to);
  const source = a.math.inline.map(entry => entry.value);
  // Prefer existing multi-dollar spans, then single-dollar ones. Otherwise a
  // new $$x$$ could consume the source $x$ and leave a seemingly valid repeat.
  const multi = new Map<string, number>();
  for (const { value, multiDollar } of a.math.inline) {
    if (multiDollar) multi.set(value, (multi.get(value) ?? 0) + 1);
  }
  const target = b.math.inline.map(({ value, multiDollar }, index) => {
    const left = multi.get(value) ?? 0;
    if (multiDollar && left) multi.set(value, left - 1);
    return { index, value, priority: !multiDollar ? 1 : left ? 0 : 2 };
  }).sort((x, y) => x.priority - y.priority);
  const inline = unmatchedMath(source, target.map(entry => entry.value), to);
  const extra: number[] = [];
  if (inline.extra.length) {
    const symbols = proseSymbols(a);
    const originals = new Set(source.map(value => value.trim()));
    for (const i of inline.extra) {
      const { index, value } = target[i];
      const symbol = value.trim();
      if (!b.math.inline[index].multiDollar && (
        INLINE_SYMBOL.test(symbol) && symbols.has(symbolKey(symbol)) ||
        originals.has(symbol) && repeatableSymbol(symbol)
      )) continue;
      extra.push(index);
    }
    extra.sort((x, y) => x - y);
  }
  if (!inline.missing.length && !extra.length && !display.missing.length && !display.extra.length) return;

  // Never quote either side in a prompt. Reserve room for each kind of
  // difference even when one list alone would exhaust the ten positions.
  const groups: [string, number[]][] = [
    ["missing source inline", inline.missing], ["extra translation inline", extra],
    ["missing source display", display.missing], ["extra translation display", display.extra],
  ];
  const changes = groups.filter(([, positions]) => positions.length);
  let remaining = 10;
  const positions = changes.map(([label, indices], i) => {
    const shown = indices.slice(0, remaining - (changes.length - i - 1));
    remaining -= shown.length;
    return `${label} ${shown.map(index => "#" + (index + 1)).join(", ")}${shown.length < indices.length ? ", ..." : ""}`;
  });
  const counts = `source -> translation: inline ${source.length} -> ${target.length}, display ${a.math.display.length} -> ${b.math.display.length}`;
  return `math content changed (${counts}; ${positions.join("; ")}): copy every source formula exactly` +
    (extra.length || display.extra.length ? " and restore extra formulas to the source wording or plain numbers. Do not add $...$ absent from the source" : "");
}

function linkLabel(node: MdNode): string {
  return node.value ?? node.alt ?? (node.children ?? []).map(linkLabel).join("");
}

const destinationLabelKey = (text: string) =>
  text.trim().replace(ABSOLUTE_URL, "").replace(/^\/\//, "").replace(/(?<!\/)\/+$/, "").toLowerCase();

function sectionProseLengths(tree: MdNode): number[] {
  const lengths = [0];
  const definitions = linkDefinitions(tree);
  const walk = (node: MdNode) => {
    if (node.type === "heading") {
      lengths.push(0);
      return;
    }
    const destination = node.type === "link" ? node.url
      : node.type === "linkReference" && node.identifier ? definitions.get(node.identifier.toUpperCase())
      : undefined;
    if (destination && destinationLabelKey(linkLabel(node)) === destinationLabelKey(destination)) return;
    // Count prose at its leaves, including descriptive link labels and image alt text.
    // Code and math are opaque nodes with no prose children.
    const text = node.type === "text" ? node.value : node.alt;
    if (text) lengths[lengths.length - 1] += proseLength(stripProseUrls(text));
    node.children?.forEach(walk);
  };
  walk(tree);
  return lengths;
}

function ratioBounds({ from, to }: { from?: string; to?: string }) {
  if (!from || !to || from === to) return;
  const compact = (lang: string) => ["ja", "zh-Hans", "zh-Hant", "th"].includes(lang);
  const pair = compact(from) && !compact(to) ? "compactToSpaced" : !compact(from) && compact(to) ? "spacedToCompact" : "other";
  return TRANSLATION_QUALITY_LIMITS.ratios[pair];
}

function checkProse(sourceLength: number, translationLength: number, bounds: ReturnType<typeof ratioBounds>): string | undefined {
  if (!bounds || sourceLength < TRANSLATION_QUALITY_LIMITS.minProseChars) return;
  const [min, max] = bounds;
  const ratio = translationLength / sourceLength;
  if (ratio < min || ratio > max) return `prose length ratio outside ${min}..${max}`;
}

function qualityMismatches(source: string, translated: string, opts: { from?: string; to?: string }) {
  const a = qualityParts(source), b = qualityParts(translated);
  const failures: string[] = [], warnings: string[] = [];
  const math = mathMismatch(a, b, opts.to);
  if (math) failures.push(math);
  // Preserve headings and tables as part of the document's structure.
  for (const key of ["heading", "table"] as const) {
    if (a.counts[key] !== b.counts[key]) failures.push(`${key} count: ${a.counts[key]} -> ${b.counts[key]}`);
  }
  const tolerance = a.counts.paragraph >= TRANSLATION_QUALITY_LIMITS.paragraphToleranceFrom ? TRANSLATION_QUALITY_LIMITS.paragraphTolerance : 0;
  if (Math.abs(a.counts.paragraph - b.counts.paragraph) > tolerance) {
    warnings.push(`paragraph count: ${a.counts.paragraph} -> ${b.counts.paragraph}`);
  }
  if (a.counts.listItem !== b.counts.listItem) {
    const change = a.counts.listItem < b.counts.listItem ? "added" : "removed";
    warnings.push(`list items: ${a.counts.listItem} -> ${b.counts.listItem} (${change})`);
  }
  const bounds = ratioBounds(opts);
  if (bounds) {
    const sourceLength = proseLength(proseOf(source));
    if (sourceLength >= TRANSLATION_QUALITY_LIMITS.minProseChars) {
      const ratio = checkProse(sourceLength, proseLength(proseOf(translated)), bounds);
      if (ratio) failures.push(`${ratio}: translate the whole source without additions`);
    }
  }
  if (a.counts.heading === b.counts.heading) {
    const targetLengths = sectionProseLengths(b.tree);
    for (const [index, length] of sectionProseLengths(a.tree).entries()) {
      if (length > 0 && targetLengths[index] === 0) {
        const section = index === 0 ? "the part before the first heading" : `the section under heading ${index}`;
        failures.push(`empty prose in ${section}: translate the content of ${section}`);
      } else {
        const ratio = checkProse(length, targetLengths[index], bounds);
        if (ratio) warnings.push(`section ${index}: ${ratio}`);
      }
    }
  }
  return { failures, warnings };
}

export type StructureCheck = {
  ok: boolean;
  // Mismatch descriptions, e.g. `code blocks: 2 -> 1`, `links: 1 URL(s) not in the source`.
  mismatches: string[];
  // Structure warnings remain visible; preservation failures use quality_mismatch.
  flags: string[];
};

// The mentions of the source that the translation lost: compared after NFKC and lower case ("＠Hana" and "@hana" are the same mention), in the prose of the translation
// (not in its code or math). The result is the mentions as they were passed in.
function missingMentions(mentions: readonly string[], prose: string): string[] {
  const fold = (s: string) => s.normalize("NFKC").toLowerCase();
  const text = fold(prose);
  return mentions.filter((mention) => !text.includes(fold(mention)));
}

function checkLinks(source: string, translated: string, mismatches: string[], flags: string[]) {
  // Translated URLs must be a subset of original URLs. Removing is allowed; additions are invented links.
  const sourceLinks = extractLinks(source);
  const added = [...extractLinks(translated)].filter((u) => !sourceLinks.has(u));
  if (added.length > 0) {
    mismatches.push(`links: ${added.length} URL(s) in the translation that are not in the source`);
    flags.push(FLAG_LINK_MISMATCH);
  }
}

// Each source mention must survive. Retry both warning and quality failures once;
// preservation and link failures hide a primary translation after the retry.
export function checkStructure(source: string, translated: string, opts: { mentions?: readonly string[]; from?: string; to?: string } = {}): StructureCheck {
  const sourceCode = extractCode(source);
  const translatedCode = extractCode(translated);
  const sourceBlockCount = sourceCode.fenced.length;
  const translatedBlockCount = translatedCode.fenced.length;
  const fencedCountChanged = sourceBlockCount !== translatedBlockCount;
  const mismatches: string[] = [];
  const flags: string[] = [];
  const sourceTree = markdown.parse(source);
  const translatedTree = markdown.parse(translated);
  if (!sameDetailsBoundaries(sourceTree, translatedTree)) {
    mismatches.push("details boundaries or nesting changed: preserve every container around the same flow blocks");
    // Structure warnings alone remain readable. A moved details boundary can
    // hide prose, so also use the existing preservation-failure hide policy.
    flags.push(FLAG_QUALITY_MISMATCH);
  } else if (!sameDetailsOpen(sourceTree, translatedTree)) {
    // No prose is lost: retry, but keep the translation readable.
    mismatches.push("details {open} changed: copy it exactly where the source has it");
  }
  if (fencedCountChanged) mismatches.push(`code blocks: ${sourceBlockCount} -> ${translatedBlockCount}`);
  const code = checkCodeContent(sourceCode, translatedCode, { skipFenced: fencedCountChanged });
  const { failures, warnings } = qualityMismatches(source, translated, opts);
  if (mismatches.length || code.countMismatch || warnings.length) flags.push(FLAG_STRUCTURE_MISMATCH);
  const mentions = missingMentions(opts.mentions ?? [], proseOf(translated)).map(lost => `mentions: ${lost} missing`);
  // Both count changes prompt a retry. A missing source block also hides the translation.
  const missingFencedBlock = translatedBlockCount < sourceBlockCount;
  if ((missingFencedBlock || code.contentChanged || failures.length || mentions.length) && !flags.includes(FLAG_QUALITY_MISMATCH)) flags.push(FLAG_QUALITY_MISMATCH);
  mismatches.push(...code.mismatches, ...failures, ...warnings, ...mentions);
  checkLinks(source, translated, mismatches, flags);
  return { ok: mismatches.length === 0, mismatches, flags };
}

const TITLE_DELIMITERS = new Map([
  ["emphasis", /[*_]/g],
  ["strong", /[*_]/g],
  ["delete", /~/g],
  ["inlineCode", /`/g],
]);
const TITLE_MARKUP = new Set([...TITLE_DELIMITERS.keys(), "code", "heading", "image", "imageReference", "linkReference"]);

function countTitleMarkup(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  const bom = text.startsWith("\uFEFF") ? 1 : 0;
  const walk = (node: MdNode) => {
    const start = node.position?.start.offset;
    const bracketLink = node.type === "link" && start !== undefined && text[start + bom] === "[";
    if (TITLE_MARKUP.has(node.type) || bracketLink) counts.set(node.type, (counts.get(node.type) ?? 0) + 1);
    node.children?.forEach(walk);
  };
  walk(markdown.parse(text) as unknown as MdNode);
  return counts;
}

export function checkTitleContent(source: string, translated: string, opts: { mentions?: readonly string[]; to?: string }): StructureCheck {
  const original = countTitleMarkup(source);
  const normalizedSource = source.normalize("NFKC");
  if (normalizedSource !== source) {
    const normalizedHeadings = countTitleMarkup(normalizedSource).get("heading") ?? 0;
    original.set("heading", Math.max(original.get("heading") ?? 0, normalizedHeadings));
  }
  const mismatches = [...countTitleMarkup(translated)]
    .filter(([type, count]) => {
      if (count <= (original.get(type) ?? 0)) return false;
      // Moving punctuation next to a word can create a node without adding delimiters.
      const delimiters = TITLE_DELIMITERS.get(type);
      return !delimiters || (translated.match(delimiters)?.length ?? 0) > (source.match(delimiters)?.length ?? 0);
    })
    .map(([type]) => `added Markdown ${type}`);
  if (!/[\r\n]/.test(source) && /[\r\n]/.test(translated)) mismatches.push("added a line break");
  const flags = mismatches.length ? [FLAG_STRUCTURE_MISMATCH] : [];
  // Keep dollar normalization local to inspection, since titles are displayed as plain text.
  const normalizedTranslation = normalizeTranslationDollars(source, translated);
  const code = checkCodeContent(extractCode(source), extractCode(normalizedTranslation), { skipFenced: true });
  const changedMath = mathMismatch(qualityParts(source), qualityParts(normalizedTranslation), opts.to);
  const lost = missingMentions(opts.mentions ?? [], translated);
  if (code.contentChanged) mismatches.push(...code.mismatches);
  if (changedMath) mismatches.push(changedMath);
  if (lost.length) mismatches.push(...lost.map(mention => `mentions: ${mention} missing`));
  if (code.contentChanged || changedMath || lost.length) flags.push(FLAG_QUALITY_MISMATCH);
  checkLinks(source, normalizedTranslation, mismatches, flags);
  return { ok: !mismatches.length, mismatches, flags };
}

// Plain chat has no code/math delimiters. Inspect literal URLs even inside
// backticks, plus link destinations, and preserve every source mention.
export function checkChatContent(source: string, translated: string, opts: { mentions?: readonly string[] } = {}): StructureCheck {
  const links = (text: string) => new Set([
    ...extractLinks(text),
    ...chatParts(text).filter(part => part.type === "link").map(part => normalizeUrl(part.href)),
  ]);
  const mismatches = missingMentions(opts.mentions ?? [], translated).map(mention => `mentions: ${mention} missing`);
  const flags = mismatches.length ? [FLAG_QUALITY_MISMATCH] : [];
  const original = links(source);
  const added = [...links(translated)].filter(url => !original.has(url));
  if (added.length) {
    mismatches.push(`links: ${added.length} URL(s) in the translation that are not in the source`);
    flags.push(FLAG_LINK_MISMATCH);
  }
  return { ok: !mismatches.length, mismatches, flags };
}
