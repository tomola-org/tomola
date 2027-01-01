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

it("preserves openings, ends and start dates and accepts legacy writes", { timeout: 60_000 }, async () => {
  const before = migrationsBefore("confirmed_reads");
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
    await query(`insert into entries (kind, author_id, lang, body) values ('topic','author','en','Article')`);
    const legacyWrite = async (day: string) => {
      await query(`insert into reading_counts (day,method,source_lang,read_lang,source,count)
        values ('${day}','browser','en','ja','search',12)`);
      await query(`insert into entry_reading_counts (entry_id,day,method,is_translated,count,end_count)
        select id,'${day}','browser',true,12,7 from entries`);
    };
    await legacyWrite("2026-04-01");
    const state = () => query("select id, started_at, end_started_on from entry_reading_metric_state");
    const initial = await state();
    await migrate(migrationsFolder());
    expect(await state()).toEqual(initial);
    expect(await query(`select read_started_on = (now() at time zone 'UTC')::date as today
      from entry_reading_metric_state`)).toEqual([{ today: true }]);
    await legacyWrite("2026-04-02");
    await migrate(migrationsFolder());
    expect(await query(`select day::text, r.count::int as opens, e.count::int as views, e.end_count::int as ends,
      r.read_count::int as site, e.read_count::int as article
      from reading_counts r join entry_reading_counts e using(day, method)
      where r.source = 'search' and e.is_translated order by day`)).toEqual([
      { day: "2026-04-01", opens: 12, views: 12, ends: 7, site: 0, article: 0 },
      { day: "2026-04-02", opens: 12, views: 12, ends: 7, site: 0, article: 0 },
    ]);
  } finally {
    try { await embedded?.close(); await scratch?.drop(); }
    finally { fs.rmSync(before, { recursive: true, force: true }); }
  }
});
