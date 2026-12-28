import { sql, type SQL } from "drizzle-orm";
import type { Db } from "~/lib/db/client.server";
import { moderationActions } from "~/lib/db/schema";

// Recreate a pre-authority record in a disposable test DB. Only the fixture
// owner may do this, and the protection is restored even on transaction failure.
export async function setLegacyAuthority(db: Db, filter: SQL) {
  await db.transaction(async tx => {
    await tx.execute(sql`alter table moderation_actions disable trigger fixed_action`);
    await tx.update(moderationActions).set({ actedAsOperator: null }).where(filter);
    await tx.execute(sql`alter table moderation_actions enable trigger fixed_action`);
  });
}
