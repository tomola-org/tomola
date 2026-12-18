import fs from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { expect, it } from "vitest";
import { migrationsFolder } from "~/lib/db/client.server";
import { PGLITE_EXTENSIONS } from "~/lib/db/pglite.server";
import { migrationsBefore } from "./helpers/migrations";

it("preserves old decisions without guessing their authority and accepts both writers", { timeout: 60_000 }, async () => {
  const before = migrationsBefore("moderation_authority");
  const client = new PGlite({ extensions: PGLITE_EXTENSIONS });
  try {
    const db = drizzle(client);
    await migrate(db, { migrationsFolder: before });
    await client.query(`insert into "user" (id, name, email) values
      ('actor', '', 'actor@example.invalid'), ('member', '', 'member@example.invalid')`);
    const oldWrite = `insert into moderation_actions (action, target_user_id, reason, actor_id, "until", note)
      values ('suspend', 'member', 'spam', 'actor', now() + interval '1 day', $1)`;
    await client.query(oldWrite, ["before"]);
    await migrate(db, { migrationsFolder: migrationsFolder() });
    await client.query(oldWrite, ["during"]);
    await client.query(`insert into moderation_actions (action, target_user_id, reason, actor_id, acted_as_operator, note)
      values ('unsuspend', 'member', 'other', 'actor', true, 'after')`);
    expect((await client.query("select note, actor_id, acted_as_operator from moderation_actions order by id")).rows).toEqual([
      { note: "before", actor_id: "actor", acted_as_operator: null },
      { note: "during", actor_id: "actor", acted_as_operator: null },
      { note: "after", actor_id: "actor", acted_as_operator: true },
    ]);
  } finally {
    await client.close();
    fs.rmSync(before, { recursive: true, force: true });
  }
});
