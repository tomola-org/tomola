import type { AiQuestionSource } from "./ai-question-materials.server";

export type NushiSurface = "public-reply" | "chat" | "private" | "workshop";
export type NushiCoverage = {
  distinctContributions: number;
  distinctAuthors: number;
  distinctThreads: number;
  replyEdges: number;
  referenceMaterials: number;
  truncated: boolean;
};

export function nushiCoverage(sources: readonly AiQuestionSource[], truncated: boolean): NushiCoverage {
  const entries = new Set<string>(), authors = new Set<string>(), threads = new Set<string>();
  const replies = new Set<string>(), materials = new Set<string>();
  for (const source of sources) {
    if (source.kind === "material") {
      if (/^v?m-/.test(source.id)) materials.add(source.id);
      continue;
    }
    const entry = /^e-(\d+)(?:-|$)/.exec(source.id)?.[1];
    if (!entry || entries.has(entry)) continue;
    entries.add(entry);
    const author = source.author.normalize("NFKC").trim().toLowerCase();
    if (author) authors.add(author);
    const thread = /\/t\/(\d+)/.exec(source.href)?.[1];
    if (thread) threads.add(thread);
    if (source.kind === "reply") replies.add(entry);
  }
  return {
    distinctContributions: entries.size, distinctAuthors: authors.size, distinctThreads: threads.size,
    replyEdges: replies.size, referenceMaterials: materials.size, truncated,
  };
}

export function canOfferNushiView(surface: NushiSurface, coverage: NushiCoverage): boolean {
  return surface !== "workshop" && coverage.distinctContributions >= 2 && coverage.distinctAuthors >= 2;
}
