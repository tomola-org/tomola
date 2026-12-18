import fs from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { expect, it } from "vitest";
import { migrationsFolder } from "~/lib/db/client.server";
import { PGLITE_EXTENSIONS } from "~/lib/db/pglite.server";
import { migrationsBefore } from "./helpers/migrations";

it("keeps old links usable without inferring delivery and accepts both invitation writers", { timeout: 60_000 }, async () => {
  const before = migrationsBefore("invitation_delivery");
  const client = new PGlite({ extensions: PGLITE_EXTENSIONS });
  try {
    const db = drizzle(client);
    await migrate(db, { migrationsFolder: before });
    const oldWrite = `insert into invitations (id, token_hash, email, expires_at)
      values ($1, $1, 'member@example.invalid', now() + interval '1 day')`;
    await client.query(oldWrite, ["before"]);
    await migrate(db, { migrationsFolder: migrationsFolder() });
    await client.query(oldWrite, ["during"]);
    await client.query(`insert into invitations (id, token_hash, email, expires_at, delivery_status, delivery_locale)
      values ('after', 'after', 'new@example.invalid', now() + interval '1 day', 'pending', 'ja')`);
    const active = await client.query(`select token_hash, delivery_status, delivery_locale from invitations
      where used_at is null and revoked_at is null and expires_at > now() order by id`);
    expect(active.rows).toEqual([
      { token_hash: "after", delivery_status: "pending", delivery_locale: "ja" },
      { token_hash: "before", delivery_status: null, delivery_locale: null },
      { token_hash: "during", delivery_status: null, delivery_locale: null },
    ]);
  } finally {
    await client.close();
    fs.rmSync(before, { recursive: true, force: true });
  }
});
