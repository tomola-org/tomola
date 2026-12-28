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

it("imports known source numbers, discards withdrawn copies and accepts a legacy write", { timeout: 60_000 }, async () => {
  const before = migrationsBefore("revision_guards");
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
    await query(`insert into entries (kind, author_id, lang, body, mention_revision)
      values ('topic','author','en','current',3)`);
    await query(`insert into entry_revisions (entry_id, editor_id, body, mention_revision, deleted_at)
      select id, author_id, '', 1, now() from entries`);
    await query(`insert into entry_mention_snapshots (entry_id, revision, body, bindings)
      select id, n, 'old duplicate', '[]' from entries, generate_series(0,3) n`);
    await query(`insert into translations(entry_id, field, lang, kind, text, mention_revision)
      select id, 'body', 'ja', 'primary', 'withdrawn', 0 from entries`);
    await query(`update entry_mention_snapshots set source_hash = 'retired' where revision = 0`);
    await query(`insert into member_signatures (user_id,entry_id,source_hash,operation,payload,payload_hash,
        challenge,credential_id,public_key,rp_id,origin,assertion,authenticator_data,client_data_json,signature)
      select author_id,id,'retired','edit','withdrawn','x','test','x','x','x','x','{}','x','x','x' from entries`);
    await query(`insert into translation_revisions(entry_id, field, lang, kind, text, source_hash, created_at, reason)
      select id,'body','ja','primary','withdrawn','retired',now(),'retranslate' from entries`);
    await query(`insert into jobs(kind, status, payload) select 'translate_entry',state,
      jsonb_build_object('entryId',id,'sourceHash','retired','paidTranslationCalls','withdrawn')
      from entries cross join unnest(array['running','failed']) state`);
    await query(`insert into jobs(kind,status,payload) select 'translation_retry_marker','done',
      jsonb_build_object('entryId',id,'sourceHash','retired','automaticRetryCount',3) from entries`);
    // Refuse ambiguous attribution even before a first withdrawal.
    await query("delete from entry_revisions");
    for (const [table, column, value] of [
      ["member_signatures", "source_hash", "'retired'"],
      ["translation_revisions", "source_hash", "'retired'"],
      ["translations", "mention_revision", "0"],
    ]) {
      await query(`update ${table} set ${column} = null`);
      await expect(migrate(migrationsFolder())).rejects.toMatchObject({
        cause: { code: "P0001", message: expect.stringContaining("unidentified post copies") },
      });
      await query(`update ${table} set ${column} = ${value}`);
    }
    await query(`insert into entry_revisions (entry_id, editor_id, body, mention_revision, deleted_at)
      select id, author_id, '', 1, now() from entries`);
    for (const [revision, withdrawn] of [[-1, false], [1, true], [3, true], [3, false], [4, false]] as const) {
      await query(`insert into entry_revisions(entry_id, editor_id, body, mention_revision, deleted_at)
        select id, author_id, 'ambiguous', ${revision}, ${withdrawn ? "now()" : "null"} from entries`);
      await expect(migrate(migrationsFolder())).rejects.toMatchObject({
        cause: { code: "P0001", message: expect.stringContaining("duplicate source numbers") },
      });
      await query("delete from entry_revisions where body = 'ambiguous'");
    }
    await query(`insert into member_signatures (user_id,operation,payload,payload_hash,
        challenge,credential_id,public_key,rp_id,origin,assertion,authenticator_data,client_data_json,signature)
      values ('author','settings','account','x','settings','x','x','x','x','{}','x','x','x')`);
    await query(`insert into entries(kind, author_id, lang, body, mention_revision, deleted_at)
      values ('topic','author','en','',2,now())`);
    await query(`insert into entry_revisions(entry_id,editor_id,body,mention_revision)
      select id,author_id,'',0 from entries cross join generate_series(1,2) where body = ''`);
    const beforeEntry = await query("select id, body, created_at, updated_at from entries order by id");
    await migrate(migrationsFolder());
    expect(await query("select id, body, created_at, updated_at from entries order by id")).toEqual(beforeEntry);
    expect(await query("select revision, body from entry_mention_snapshots order by revision"))
      .toEqual([{ revision: 2, body: "" }, { revision: 3, body: "" }]);
    expect(await query("select id from translations")).toHaveLength(0);
    expect(await query("select operation from member_signatures")).toEqual([{ operation: "settings" }]);
    expect(await query("select id from translation_revisions")).toHaveLength(0);
    expect(await query("select kind from jobs")).toEqual([{ kind: "translation_retry_marker" }]);
    await expect(query(`insert into entry_mention_snapshots(entry_id,revision,body,bindings)
      select id,0,'withdrawn','[]' from entries where deleted_at is null`)).rejects.toMatchObject({ code: "23514" });
    await query(`insert into translations(entry_id, field, lang, kind, text, mention_revision)
      select id, 'body', 'ja', 'primary', 'live', 3 from entries where deleted_at is null`);
    expect(await query("select revision from revision_control.translation_uses where active")).toEqual([{ revision: 3 }]);
    await migrate(migrationsFolder());
    expect(await query("select text from translations")).toEqual([{ text: "live" }]);
  } finally {
    try { await embedded?.close(); await scratch?.drop(); }
    finally { fs.rmSync(before, { recursive: true, force: true }); }
  }
});
