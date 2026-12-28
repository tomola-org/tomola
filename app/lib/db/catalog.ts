import { check, pgSchema, primaryKey, text } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

// These vocabularies are migration-owned. Site activation, translation
// eligibility and preview access are separate decisions at request time.
export const catalog = pgSchema("catalog");

export const languageTags = catalog.table("language_tags", {
  tag: text("tag").primaryKey(),
}, t => [check("language_tag_is_concrete", sql`${t.tag} <> 'other'`)]);

const tags = (name: string) => catalog.table(name, {
  tag: text("tag").primaryKey().references(() => languageTags.tag),
});

export const interfaceLanguages = tags("interface_languages");
export const translationLanguages = tags("translation_languages");
export const moderatorLanguages = tags("moderator_languages");
// The extra category represents unknown or not-yet-supported source text.
export const sourceLanguages = catalog.table("source_languages", {
  tag: text("tag").primaryKey(),
  languageTag: text("language_tag").references(() => languageTags.tag),
}, t => [check("source_tag_matches", sql`${t.languageTag} is not distinct from nullif(${t.tag}, 'other')`)]);
export const languageAreas = catalog.table("language_areas", {
  area: text("area").primaryKey(),
});

export const actionTargets = catalog.table("action_targets", {
  action: text("action").notNull(),
  kind: text("kind").notNull(),
}, t => [primaryKey({ columns: [t.action, t.kind] })]);
