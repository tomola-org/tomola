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

it("preserves existing villages and accepts old writers after adding the knowledge shelf", { timeout: 60_000 }, async () => {
  const before = migrationsBefore("village_ai_materials");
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
    await query("insert into villages (slug,kind,name) values ('migration-shelf','open','Existing village')");
    const original = await query("select id,slug,kind,name from villages order by id");
    await migrate(migrationsFolder());
    expect(await query("select id,slug,kind,name from villages order by id")).toEqual(original);
    expect(await query("select nushi_cross_village from villages where slug='migration-shelf'")).toEqual([{ nushi_cross_village: false }]);
    await query("insert into villages (slug,kind,name) values ('old-writer','open','Old writer')");
    await query("insert into village_ai_materials (village_id,body) select id,'Public supplement' from villages where slug='migration-shelf'");
    await expect(query("update village_ai_materials set lang='invalid'")).rejects.toThrow();
    await expect(query("update village_ai_materials set lang_code='eng'")).rejects.toThrow();
    await migrate(migrationsFolder());
    expect(await query("select body,version from village_ai_materials")).toEqual([{ body: "Public supplement", version: 1 }]);
  } finally {
    try { await embedded?.close(); await scratch?.drop(); }
    finally { fs.rmSync(before, { recursive: true, force: true }); }
  }
});
