export type Split = { found: false } | { found: true; raw: string; body: string; closed: boolean };

// Extract leading frontmatter. Return found: false unless the first line, ignoring BOM, is exactly 「---」. Return closed: false without a closing line.
export function splitFrontmatter(text: string): Split {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const open = /^---[ \t]*(?:\r?\n|$)/.exec(source);
  if (!open) return { found: false };
  const rest = source.slice(open[0].length);
  const close = /(?:^|\r?\n)(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(rest);
  if (!close) return { found: true, raw: rest, body: "", closed: false };
  return { found: true, raw: rest.slice(0, close.index), body: rest.slice(close.index + close[0].length), closed: true };
}

export function withoutLeadingBlankLines(body: string) {
  return body.replace(/^(?:\r?\n)+/, "");
}

// Before parsing, either the entire text or the text after the closing delimiter might be the saved body.
export function possiblePastedBodies(text: string): string[] {
  const split = splitFrontmatter(text);
  return split.found && split.closed ? [text, withoutLeadingBlankLines(split.body)] : [text];
}
