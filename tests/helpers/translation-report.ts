import { eq } from "drizzle-orm";
import type { Db } from "~/lib/db/client.server";
import { entries, translations } from "~/lib/db/schema";
import type { Lang } from "~/lib/languages";
import { translationVersion } from "~/lib/translation-version.server";

export async function seedReportTranslation(db: Db, entryId: number, lang: Lang, field: "title" | "body") {
  const [entry] = await db.select().from(entries).where(eq(entries.id, entryId));
  const [row] = await db.insert(translations).values({
    entryId, lang, field, kind: "primary", engine: "fake", model: "fake-1", text: `[${lang}] ${entry[field]}`,
    sourceHash: entry.sourceHash, mentionRevision: entry.mentionRevision,
  }).returning();
  const version = translationVersion(entry, lang, field, row);
  if (!version) throw new Error("Expected a reportable translation");
  return version;
}
