import fs from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { migrate as migratePglite } from "drizzle-orm/pglite/migrator";
import { drizzle as drizzlePg } from "drizzle-orm/node-postgres";
import { migrate as migratePg } from "drizzle-orm/node-postgres/migrator";
import { expect, it } from "vitest";
import { migrationsFolder } from "~/lib/db/client.server";
import { PGLITE_EXTENSIONS } from "~/lib/db/pglite.server";
import { migrationsBefore } from "./helpers/migrations";
import { PG_MODE } from "./helpers/pg-test";
import { createScratchDb } from "./helpers/pg-real";

it("keeps earlier publication times unknown and timestamps writes from the previous version", { timeout: 60_000 }, async () => {
  const before = migrationsBefore("entry_publication");
  let scratch: Awaited<ReturnType<typeof createScratchDb>> | null = null;
  let embedded: PGlite | null = null;
  try {
    scratch = PG_MODE ? await createScratchDb({ migrate: false }) : null;
    embedded = scratch ? null : new PGlite({ extensions: PGLITE_EXTENSIONS });
    const client = scratch ? await scratch.admin() : null;
    const query = async (sql: string) => client ? (await client.query(sql)).rows : (await embedded!.query(sql)).rows;
    const migrate = async (folder: string) => client
      ? migratePg(drizzlePg(client), { migrationsFolder: folder })
      : migratePglite(drizzlePglite(embedded!), { migrationsFolder: folder });
    await migrate(before);
    await query(`insert into "user" (id, name, email) values ('author', '', 'author@example.invalid')`);
    const oldWrite = `insert into entries (kind, author_id, lang, title, body, created_at)
      values ('topic', 'author', 'en', 'Title', 'Reprinted text', '2001-01-01T00:00:00Z')`;
    await query(oldWrite);
    const original = await query("select id, body, created_at, changed_at, last_activity_at from entries");
    await migrate(migrationsFolder());
    expect(await query("select id, body, created_at, changed_at, last_activity_at from entries")).toEqual(original);
    await query(oldWrite);
    const times = "select published_at, published_at > created_at as recorded from entries order by id";
    const rows = await query(times);
    expect(rows).toEqual([{ published_at: null, recorded: null }, { published_at: expect.any(Date), recorded: true }]);
    await query("update entries set body = 'Corrected', updated_at = now()");
    expect(await query(times)).toEqual(rows);
  } finally {
    try { await embedded?.close(); await scratch?.drop(); }
    finally { fs.rmSync(before, { recursive: true, force: true }); }
  }
});
