import { LATIN_SCRIPT_LANGS } from "../languages";

export function mixedScriptTarget(from: string, to: string) {
  if (from !== "ja" && from !== "zh-Hans" && from !== "zh-Hant") return null;
  return to === "ko" ? "Hangul" : LATIN_SCRIPT_LANGS.includes(to) ? "Latin" : null;
}

const MAX_FRAGMENTS = 5;
const note = (fragments: string[]) =>
  `Your previous translation mixed scripts in these words: ${fragments.join(", ")}. Rewrite them using words in the target language. Translate the entire text again, following all the same instructions.`;

// The draft estimate counts UTF-8 bytes. Each of the twelve letters can take four bytes.
export const MAX_MIXED_SCRIPT_NOTE = note(Array(MAX_FRAGMENTS).fill("𠀀".repeat(12)));

export function mixedScriptRetryNote(matches: Iterable<{ prose: string; index: number }>) {
  const fragments: string[] = [];
  for (const { prose, index } of matches) {
    // Only copy letters at the boundary into the instructions. Allow two UTF-16 units per letter.
    const left = prose.slice(Math.max(0, index - 12), index).replace(/\p{M}/gu, "").match(/\p{L}{1,6}$/u);
    const right = prose.slice(index, index + 12).replace(/\p{M}/gu, "").match(/^\p{L}{1,6}/u);
    const fragment = (left?.[0] ?? "") + (right?.[0] ?? "");
    if (!fragments.includes(fragment)) fragments.push(fragment);
    if (fragments.length === MAX_FRAGMENTS) break;
  }
  return fragments.length ? note(fragments) : undefined;
}
