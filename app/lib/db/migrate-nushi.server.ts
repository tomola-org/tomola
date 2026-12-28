import { sql } from "drizzle-orm";
import type { Db } from "./client.server";

// Only the migration login can access the work list. An empty list costs one
// query regardless of the number of posts, edits or prior withdrawals.
export async function migrateWithdrawnNushiCopies(db: Db): Promise<number> {
  let repaired = 0;
  for (;;) {
    const pending = await db.execute(sql`select entry_id, last_revision from revision_control.nushi_repairs
      order by entry_id, last_revision limit 100`) as { rows: { entry_id: number | string; last_revision: number }[] };
    if (!pending.rows.length) return repaired;
    const { eraseRevisionNushiCopies } = await import("../nushi-retention.server");
    for (const row of pending.rows) {
      const id = Number(row.entry_id);
      if (!Number.isSafeInteger(id)) throw new Error("Invalid entry identifier during answer cleanup");
      repaired += await db.transaction(async tx => {
        await tx.execute(sql`select t.id from entries e join entries t on t.id = coalesce(e.thread_id, e.id)
          where e.id = ${id} for no key update of t`);
        await tx.execute(sql`select id from entries where id = ${id} for no key update`);
        // The claim is rolled back together with all dependent updates if
        // this cleanup is interrupted. Completed intervals are never replayed.
        const claimed = await tx.execute(sql`delete from revision_control.nushi_repairs
          where entry_id = ${id} and last_revision = ${row.last_revision}
          returning first_revision`) as { rows: { first_revision: number }[] };
        if (!claimed.rows.length) return 0;
        await eraseRevisionNushiCopies(tx, id, claimed.rows[0].first_revision, row.last_revision, new Date());
        return 1;
      });
    }
  }
}
