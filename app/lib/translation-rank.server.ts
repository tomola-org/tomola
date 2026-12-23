import { sql, type SQLWrapper } from "drizzle-orm";
import { entries, translations } from "./db/schema";
import { HIDDEN_PRIMARY_FLAGS } from "./llm/flags";

// SQL counterpart of pickTranslation: current human, usable primary, then stale human.
export function translationRank(source: { sourceHash: SQLWrapper; mentionRevision: SQLWrapper } = entries) {
  const sameMentions = sql`(${translations.mentionRevision} is null or ${translations.mentionRevision} = ${source.mentionRevision})`;
  const hidden = sql`array[${sql.join(HIDDEN_PRIMARY_FLAGS.map(flag => sql`${flag}`), sql`, `)}]::text[]`;
  return sql<number | null>`case
    when ${translations.kind} = 'human' then case when 'stale' = any(${translations.flags}) or not ${sameMentions} then 2 else 0 end
    when ${translations.kind} = 'primary' and ${source.sourceHash} is not null
      and ${translations.sourceHash} = ${source.sourceHash} and ${sameMentions}
      and not (${translations.flags} && ${hidden}) then 1
    else null end`;
}
