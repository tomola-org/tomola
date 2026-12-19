import { describe, expect, it } from "vitest";
import { entryEditDiff } from "~/lib/entry-edit-diff.server";

function compare(before: string, after: string) {
  const diff = entryEditDiff(before, after);
  expect(diff.parts.filter(p => p.kind !== "added").map(p => p.text).join("")).toBe(before);
  expect(diff.parts.filter(p => p.kind !== "removed").map(p => p.text).join("")).toBe(after);
  return diff;
}

describe("entry edit diff", () => {
  it("keeps separated changes in order and marks only replaced words", () => {
    const diff = compare(
      "The small house stands beside the lake. Keep this sentence. The pale flowers grow near the road.",
      "The large house stands beside the lake. Keep this sentence. The blue flowers grow near the road.",
    );
    expect(diff.parts).toEqual([
      { kind: "same", text: "The " }, { kind: "removed", text: "small" }, { kind: "added", text: "large" },
      { kind: "same", text: " house stands beside the lake. Keep this sentence. The " },
      { kind: "removed", text: "pale" }, { kind: "added", text: "blue" }, { kind: "same", text: " flowers grow near the road." },
    ]);
  });

  it.each([
    ["https://example.org/path", "https://examplf.org/path"],
    ["https://example.org/path", "https://example.org/paths"],
    ["https://example.org/path?key=1", "https://example.org/path?key=2"],
    ["https://example.org/path?Key=1", "https://example.org/path?Key=2"],
    ["https://example.org/old?Key=1", "https://example.org/new?Key=1"],
  ])("keeps changed Markdown URL destinations intact (%s to %s)", (before, after) => {
    const diff = compare(
      `Read the old reference here: [guide](${before}) for more details.`,
      `Read the new reference here: [guide](${after}) for more details.`,
    );
    expect(diff.parts).toEqual([
      { kind: "same", text: "Read the " }, { kind: "removed", text: "old" }, { kind: "added", text: "new" },
      { kind: "same", text: " reference here: [guide](" }, { kind: "removed", text: before },
      { kind: "added", text: after }, { kind: "same", text: ") for more details." },
    ]);
  });

  it("keeps reference definition URL destinations intact", () => {
    const before = "https://example.org/old/path", after = "https://example.org/new/path";
    expect(compare(`[guide]: ${before}\n`, `[guide]: ${after}\n`).parts).toEqual([
      { kind: "same", text: "[guide]: " }, { kind: "removed", text: before },
      { kind: "added", text: after }, { kind: "same", text: "\n" },
    ]);
  });

  it("includes the URL prefix when sentence matching splits a query from its URL", () => {
    const before = "https://example.org/path?Key=1", after = "https://example.org/path?Key=2";
    expect(compare(`Read the reference at ${before} for more details.`, `Read the reference at ${after} for more details.`).parts).toEqual([
      { kind: "same", text: "Read the reference at " }, { kind: "removed", text: before },
      { kind: "added", text: after }, { kind: "same", text: " for more details." },
    ]);
  });

  it.each([... "（）［］｛｝「」『』【】〈〉《》、。，．！？：；"])("ends a URL before CJK punctuation %s", punctuation => {
    const before = "https://example.org/資料?Key=1", after = "https://example.org/資料?Key=2";
    const prefix = "詳しい情報については（", suffix = punctuation + "を参照してください。次の文は変わりません。";
    expect(compare(prefix + before + suffix, prefix + after + suffix).parts).toEqual([
      { kind: "same", text: prefix }, { kind: "removed", text: before },
      { kind: "added", text: after }, { kind: "same", text: suffix },
    ]);
  });

  it("keeps substantially rewritten sentences intact", () => {
    const before = "The cats are sleeping by the window.";
    const after = "A storm destroyed the old bridge.";
    expect(compare(before, after).parts).toEqual([{ kind: "removed", text: before }, { kind: "added", text: after }]);
  });

  it("finds common words in Japanese without spaces", () => {
    const diff = compare("明日は公園で友人と散歩します。", "明日は公園で友人と運動します。");
    expect(diff.parts).toEqual([
      { kind: "same", text: "明日は公園で友人と" }, { kind: "removed", text: "散歩" },
      { kind: "added", text: "運動" }, { kind: "same", text: "します。" },
    ]);
  });

  it("folds long unchanged text at the start, between edits and at the end", () => {
    const stable = Array.from({ length: 30 }, (_, i) => `Unchanged paragraph ${i}.\n`).join("");
    const before = `${stable}Old first.\n${stable}Old second.\n${stable}`;
    const after = `${stable}New first.\n${stable}New second.\n${stable}`;
    const diff = compare(before, after);
    const folds = diff.parts.filter(p => p.kind === "collapsed");
    expect(folds).toHaveLength(3);
    for (const part of folds) {
      expect(part.count).toBe([...part.text].length);
      expect(part.text.endsWith("\n") || part.text.startsWith("\n")).toBe(true);
    }
    const shown = diff.parts.filter(p => p.kind !== "collapsed" && p.kind !== "added").map(p => p.text).join("");
    expect(shown).toContain("Unchanged paragraph 29.\nOld first.");
    expect(shown).toContain("Unchanged paragraph 0.\nUnchanged paragraph 1.");
    expect(shown).toContain("Unchanged paragraph 29.\nOld second.");
  });

  it("bounds context in long lines while preserving Unicode code points", () => {
    const stable = "Shared words 😀 ".repeat(100);
    const diff = compare(`${stable}old ending`, `${stable}new ending`);
    expect(diff.parts[0]).toMatchObject({ kind: "collapsed" });
    expect(diff.parts[1]).toMatchObject({ kind: "same" });
    expect([...diff.parts[1].text].length).toBeLessThan(401);
  });

  it("preserves whitespace changes and empty or unchanged inputs", () => {
    expect(compare("", "😀\n").parts).toEqual([{ kind: "added", text: "😀\n" }]);
    expect(compare("😀\n", "").parts).toEqual([{ kind: "removed", text: "😀\n" }]);
    expect(compare("Keep the words here.", "Keep  the words here.").parts).toContainEqual({ kind: "added", text: "  " });
    expect(compare("Keep the words here.\n", "Keep the words here.\n\n").parts).toContainEqual({ kind: "added", text: "\n" });
    expect(compare("Unchanged", "Unchanged").parts).toEqual([{ kind: "same", text: "Unchanged" }]);
    expect(compare("", "").parts).toEqual([]);
  });

  it("falls back intact when sentence or word matching exceeds the work limit", () => {
    const before = "Old sentence. ".repeat(600);
    const after = "New sentence. ".repeat(600);
    expect(compare(before, after).parts).toEqual([{ kind: "removed", text: before }, { kind: "added", text: after }]);
    const longBefore = "old words ".repeat(300) + "end";
    const longAfter = "new words ".repeat(300) + "end";
    expect(compare(longBefore, longAfter).parts).toEqual([{ kind: "removed", text: longBefore }, { kind: "added", text: longAfter }]);
  });

  it.each(["\n", ""])("folds distant small edits in 1500 Japanese sentences (separator %j)", separator => {
    const sentences = Array.from({ length: 1500 }, (_, i) => `資料${i.toString().padStart(4, "0")}の内容を詳しく確認します。`);
    const edited = [...sentences];
    for (const i of [40, 750, 1450]) edited[i] = edited[i].replace(/0(?=の内容)/, "1");
    const before = sentences.join(separator), after = edited.join(separator);
    const diff = compare(before, after);
    expect(diff.parts.filter(p => p.kind === "removed").map(p => p.text)).toEqual(["0040", "0750", "1450"]);
    expect(diff.parts.filter(p => p.kind === "added").map(p => p.text)).toEqual(["0041", "0751", "1451"]);
    expect(diff.parts.filter(p => p.kind === "collapsed")).toHaveLength(4);
  });

  it.each(["\n", ""])("keeps distant replacements at their positions among identical sentences (separator %j)", separator => {
    const sentences = Array<string>(1500).fill("これは番号1の資料の内容を確認します。");
    const edited = [...sentences];
    for (const i of [40, 750, 1450]) edited[i] = edited[i].replace("1", "2");
    const diff = compare(sentences.join(separator), edited.join(separator));
    expect(diff.parts.filter(p => p.kind === "removed").map(p => p.text)).toEqual(["1", "1", "1"]);
    expect(diff.parts.filter(p => p.kind === "added").map(p => p.text)).toEqual(["2", "2", "2"]);
    expect(diff.parts.filter(p => p.kind === "collapsed")).toHaveLength(4);
  });

  it.each(["insert", "delete", "swap"] as const)("preserves unchanged paragraphs around a paragraph %s", operation => {
    const paragraphs = Array.from({ length: 700 }, (_, i) => `Paragraph ${i} describes the subject.\nSecond line of paragraph ${i}.\n\n`);
    const edited = [...paragraphs];
    if (operation === "insert") edited.splice(350, 0, "An entirely new paragraph.\n\n");
    if (operation === "delete") edited.splice(350, 1);
    if (operation === "swap") [edited[350], edited[351]] = [edited[351], edited[350]];
    const diff = compare(paragraphs.join(""), edited.join(""));
    const unchanged = diff.parts.filter(p => p.kind === "same" || p.kind === "collapsed").map(p => p.text).join("");
    expect(unchanged).toContain(paragraphs.slice(0, 350).join(""));
    expect(unchanged).toContain(paragraphs.slice(352).join(""));
  });

  it("aligns thousands of repeated lines with distant replacements", () => {
    const lines = Array.from({ length: 6000 }, (_, i) => `Keep this repeated line ${i % 5}.\n`);
    const edited = [...lines];
    for (const i of [10, 3000, 5990]) edited[i] = edited[i].replace("line", "word");
    const diff = compare(lines.join(""), edited.join(""));
    expect(diff.parts.filter(p => p.kind === "removed").map(p => p.text)).toEqual(["line", "line", "line"]);
    expect(diff.parts.filter(p => p.kind === "added").map(p => p.text)).toEqual(["word", "word", "word"]);
  });

  it("falls back on a completely different many-line middle after the coarse work limit", () => {
    const prefix = "Unchanged introduction.\n", suffix = "Unchanged conclusion.\n";
    const before = "Old sentence.\n".repeat(3000), after = "New sentence.\n".repeat(3000);
    expect(compare(prefix + before + suffix, prefix + after + suffix).parts).toEqual([
      { kind: "same", text: prefix }, { kind: "removed", text: before },
      { kind: "added", text: after }, { kind: "same", text: suffix },
    ]);
  });

  it.each([7, 4])("keeps scattered single-character edits local after the coarse work limit (interval %i)", interval => {
    const lines = Array.from({ length: 3000 }, (_, i) => `資料${i}の番号1について内容を確認します。\n`);
    // The second pattern changes exactly half of the lines, including both ends.
    const edited = lines.map((line, i) => i % interval === 0 || (interval === 4 && i % interval === 3)
      ? line.replace("番号1", "番号2") : line);
    const changed = lines.filter((line, i) => line !== edited[i]).length;
    const diff = compare(lines.join(""), edited.join(""));
    expect(diff.parts.filter(p => p.kind === "removed").map(p => p.text)).toEqual(Array(changed).fill("1"));
    expect(diff.parts.filter(p => p.kind === "added").map(p => p.text)).toEqual(Array(changed).fill("2"));
  });

  it("aligns a shifted many-line text when Myers finds a short edit path", () => {
    const lines = Array.from({ length: 3000 }, (_, i) => `Paragraph ${i} describes the subject.\n`);
    const added = "An entirely new paragraph.\n";
    const diff = compare(lines.join(""), lines.slice(1).join("") + added);
    expect(diff.parts.filter(p => p.kind === "removed").map(p => p.text)).toEqual([lines[0]]);
    expect(diff.parts.filter(p => p.kind === "added").map(p => p.text)).toEqual([added]);
  });

  it("falls back intact for shifted lines with many edits and few positional matches", () => {
    const lines = Array.from({ length: 3000 }, (_, i) => `資料${i}の番号1について内容を確認します。\n`);
    const edited = lines.slice(1).map((line, i) => i % 7 === 0 ? line.replace("番号1", "番号2") : line);
    const before = lines.join(""), after = edited.join("") + "新しい段落です。\n";
    expect(compare(before, after).parts).toEqual([{ kind: "removed", text: before }, { kind: "added", text: after }]);
  });

  it("preserves line-spanning sentences and URLs after coarse alignment", () => {
    const shared = "変わらない行。\n".repeat(1000);
    const before = "The old sentence\ncontinues here.\n" + shared + "詳しい情報は（https://example.org/資料?Key=1）を参照。\n";
    const after = "The new sentence\ncontinues here.\n" + shared + "詳しい情報は（https://example.org/資料?Key=2）を参照。\n";
    const diff = compare(before, after);
    expect(diff.parts.filter(p => p.kind === "removed").map(p => p.text)).toEqual(["old", "https://example.org/資料?Key=1"]);
    expect(diff.parts.filter(p => p.kind === "added").map(p => p.text)).toEqual(["new", "https://example.org/資料?Key=2"]);
  });

  it("reconstructs both texts across mixed newline, URL and Unicode edits", () => {
    let seed = 42;
    const random = (limit: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % limit;
    };
    const samples = ["abc ", "文。", "\n", "\r\n", "👩🏽‍💻", "https://example.org/資料?Key=1", "）", "\u00a0", "\u3000"];
    for (let trial = 0; trial < 100; trial++) {
      const original = Array.from({ length: 40 }, () => samples[random(samples.length)]);
      const edited = [...original];
      for (let edit = 0; edit < 6; edit++) edited.splice(random(edited.length + 1), random(3), samples[random(samples.length)]);
      compare(original.join(""), edited.join(""));
    }
  });

  it("shares the word matching budget across multiple replacements", () => {
    const before = "Old " + "shared text ".repeat(100) + "old end. ";
    const after = "New " + "shared text ".repeat(100) + "new end. ";
    const separator = "Keep this sentence. ";
    const diff = compare(before + separator + before, after + separator + after);
    expect(diff.parts.filter(p => p.kind === "removed").map(p => p.text)).toContain(before.trimEnd() + " ");
    expect(diff.parts.some(p => p.kind === "removed" && p.text === "Old")).toBe(true);
  });
});
