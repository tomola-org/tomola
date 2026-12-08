import { eq } from "drizzle-orm";
import type { Db } from "~/lib/db/client.server";
import { drafts, draftTranslationReports, draftTranslations } from "~/lib/db/schema";
import { draftTranslationFingerprint } from "~/lib/draft-translations.server";

export const draftTranslationPrivateMarkers = ["private-term-spelling", "private-draft-translation", "private-report-excerpt", "private-report-note"] as const;

export async function seedDraftTranslationPrivacy(db: Db, draftId: number, source: string) {
  const [translation, text, excerpt, note] = draftTranslationPrivateMarkers;
  const lang = "fr";
  const now = new Date();
  const [draft] = await db.update(drafts).set({ translationTerms: [{ lang, source, translation }] })
    .where(eq(drafts.id, draftId)).returning();
  const target = { draftId, lang, field: "body", generation: 1, ...draftTranslationFingerprint(draft, lang) } as const;
  await db.insert(draftTranslations).values({
    ...target, text, engine: "fake", model: "fake", promptVersion: "fixture", flags: [], fallback: false, updatedAt: now,
  });
  await db.insert(draftTranslationReports).values({ ...target, state: "open", failed: false, excerpt, note, createdAt: now });
}
