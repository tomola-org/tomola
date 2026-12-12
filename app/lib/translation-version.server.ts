import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "./db/client.server";
import { entries, translations } from "./db/schema";
import { isStale, pickTranslation, SHOWN_KINDS } from "./display";
import { isLang, type Lang } from "./languages";

type Field = "title" | "body";
type Source = { id: number; sourceHash: string | null };
type VersionedText = { text: string; kind: string; flags: readonly string[]; sourceHash: string | null };

// Human corrections and retries can replace the same row without changing the
// original. Bind each action to the selected text, before HTML decoration.
export function translationVersion(entry: Source, lang: Lang, field: Field, row: VersionedText | null) {
  if (!row || isStale(row.flags) || row.sourceHash !== entry.sourceHash) return null;
  return createHash("sha256").update(JSON.stringify([entry.id, entry.sourceHash, lang, field, row.kind, row.text])).digest("base64url");
}

// Read after taking the post lock, which also serializes edits, retries and human corrections.
async function currentVersions(db: Db, entry: Source, lang: Lang, fields: Field[]) {
  const stored = await db.select({
    entryId: translations.entryId, lang: translations.lang, field: translations.field,
    text: translations.text, kind: translations.kind, flags: translations.flags, sourceHash: translations.sourceHash,
    mentionRevision: translations.mentionRevision, revision: entries.mentionRevision,
  }).from(translations).innerJoin(entries, eq(entries.id, translations.entryId)).where(and(
    eq(translations.entryId, entry.id), eq(translations.lang, lang),
    inArray(translations.field, fields), inArray(translations.kind, [...SHOWN_KINDS]),
  ));
  // The title-only list path doesn't need the response renderer.
  const rows = fields.includes("body") ? await (await import("./response-line.server")).localizeResponseBodies(db, stored) : stored;
  return (field: Field) => {
    const selected = pickTranslation(rows.filter(r => r.field === field), entry.sourceHash, rows[0]?.revision);
    return translationVersion(entry, lang, field, selected);
  };
}

export async function matchesTranslationVersion(db: Db, entry: Source, lang: Lang, field: Field, version: string | null) {
  if (!version) return false;
  const current = await currentVersions(db, entry, lang, [field]);
  return current(field) === version;
}

export async function matchesQuestionView(db: Db, entry: Source, view: string | null) {
  if (view === "original") return true;
  if (!view || view.length > 128) return false;
  const [lang, title, body, extra] = view.split(":");
  if (!isLang(lang) || !title || body === "" || extra !== undefined) return false;
  // The list only displays the title. A missing translated title on the
  // detail page falls back to the original, guarded by questionSourceHash.
  const current = await currentVersions(db, entry, lang, body ? ["title", "body"] : ["title"]);
  return (title === "-" ? !!body && current("title") === null : title === current("title")) &&
    (body === undefined || body === current("body"));
}
