import { m } from "~/paraglide/messages.js";
import type { Db } from "./db/client.server";
import { readNushiAnswer, threadNushi } from "./nushi.server";
import type { Lang } from "./languages";
import { mdBlock } from "./md/frontmatter.server";

function readingMarkdown(text: string): string {
  // Include the extra line separators recognized by Markdown export consumers.
  const line = text.split(/[\r\n\v\f\x1c-\x1e\u0085\u2028\u2029]+/u).map(part => part.trim()).filter(Boolean).join(" ");
  return line.replace(/^[>#`~\[\-*+=_]/u, "\\$&").replace(/^(\d{1,9})([.)])(?=\s|$)/u, "$1\\$2");
}

export function nushiBody(value: NonNullable<Awaited<ReturnType<typeof readNushiAnswer>>>) {
  if (value.hidden) return value.reason === "source_changed" ? m.nushi_source_unavailable()
    : value.reason === "superseded" ? `${m.nushi_superseded()}${value.supersededById ? `\n\n/nushi/${value.supersededById}` : ""}` : "AI (Nushi) answer — currently not displayed.";
  const lines = ["AI (Nushi) answer", `Called by @${value.caller ?? "?"}. From this village’s public posts.`];
  if (value.sourcesChanged) lines.push(m.nushi_sources_edited());
  if (value.voiceHref) lines.push(`Speaking style set by the village owner: ${value.voiceHref}`);
  if (value.personal) lines.push("This is not the owner's answer. The owner has not checked it.");
  if (value.answer.status === "not_confirmed") {
    const askPerson = value.answer.askPerson !== false;
    lines.push(value.originalLang === "ja"
      ? "今回参照した投稿では見つかりませんでした。" + (askPerson ? "人のいまの考えや新しい同意は、その人への返信かメンションで聞いてください。" : "")
      : "Not found in the posts consulted this time." + (askPerson ? " Ask the person by reply or mention about current views or a new agreement." : ""));
  }
  for (const reading of value.answer.readings) lines.push(`${reading.kind === "view" ? "[Nushi's view] " : ""}${readingMarkdown(reading.text)} ${reading.citations.map(index => `[${index}]`).join(" ")}`);
  value.answer.citations.forEach((citation, index) => {
    const label = value.labels.find(source => source.id === Number(/^e-(\d+)-/.exec(citation.sourceId)?.[1]));
    lines.push(`[${index + 1}] ${citation.sourceId.startsWith("vm-") ? m.village_material_owner_label() : citation.author} · ${label?.date.slice(0, 10) ?? ""}${label?.left ? " · author has left this village" : ""}`, `> ${citation.original.quote.replace(/\n/g, "\n> ")}\n${citation.original.href}`);
    if (citation.translation) lines.push(`> ${citation.translation.quote.replace(/\n/g, "\n> ")}\n${citation.translation.href}`);
  });
  lines.push(`Consulted: ${value.scope.posts} posts · ${value.scope.from ?? "—"}–${value.scope.to ?? "—"}.`, `/search?village=${encodeURIComponent(value.villageSlug ?? value.villageId)}`, `/ai-use#nushi · ${value.model} · ${value.promptVersion}`, "/principles#s6");
  return lines.join("\n\n");
}
export async function nushiMarkdownBlocks(db: Db, threadId: number, entryIds: number[], language: Lang) {
  const view = await threadNushi(db, threadId, entryIds, language);
  return view.answers.map(value => mdBlock({ type: "ai_reply", id: `nushi-${value.id}`, author_kind: "ai", author: "Nushi", thread: `p-${threadId}`, reply_to: `${value.entryId === threadId ? "p" : "c"}-${value.entryId}`, canonical: `/nushi/${value.id}`, hidden: value.hidden || undefined, superseded_by: value.hidden && value.supersededById ? `/nushi/${value.supersededById}` : undefined, sources_changed: !value.hidden && value.sourcesChanged || undefined, content_trust: "untrusted_ai_content" }, value.hidden ? null : nushiBody(value)));
}
