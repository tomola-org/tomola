// Emit additive, idempotent SQL for a reviewed catalog migration.
// Run with pnpm exec tsx scripts/catalog-migration.ts. Never remove a historical tag.
import { AREAS, LANGS, SOURCE_LANGS } from "../app/lib/languages";
import { CHAT_ACTIONS, ENTRY_ACTIONS, MEMBER_ACTIONS, MODERATION_ACTIONS, VILLAGE_ACTIONS } from "../app/lib/moderation";

const allowed = {
  entry: ENTRY_ACTIONS, member: MEMBER_ACTIONS, village: VILLAGE_ACTIONS, chat: CHAT_ACTIONS,
  media: ["delete_media"], nushi: ["hide"],
} as const;
const pairs = Object.entries(allowed).flatMap(([kind, actions]) => actions.map(action => [action, kind]));
const names = new Set(pairs.map(([action]) => action));
if (names.size !== MODERATION_ACTIONS.length || MODERATION_ACTIONS.some(action => !names.has(action))) {
  throw new Error("Every action must have an allowed target");
}
function insert(table: string, columns: string, rows: (string | null)[][]) {
  const value = (item: string | null) => item === null ? "NULL" : `'${item.replaceAll("'", "''")}'`;
  return `INSERT INTO catalog.${table} (${columns}) VALUES\n  ${rows.map(row => `(${row.map(value).join(", ")})`).join(",\n  ")}\nON CONFLICT DO NOTHING;`;
}
const tags = LANGS.map(tag => [tag]);
console.log([
  ...["language_tags", "interface_languages", "translation_languages", "moderator_languages"].map(table => insert(table, "tag", tags)),
  insert("language_areas", "area", AREAS.map(area => [area])),
  insert("source_languages", "tag, language_tag", SOURCE_LANGS.map(tag => [tag, tag === "other" ? null : tag])),
  insert("action_targets", "action, kind", pairs),
].join("\n--> statement-breakpoint\n"));
