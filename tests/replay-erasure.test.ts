import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrateDatabase } from "../app/lib/db/migrate.server";
import * as schema from "../app/lib/db/schema";
import { pendingReceipts, readJournal, type Journal, type Receipt } from "../scripts/replay-erasure-log";
import { addMember } from "./helpers/db";
import { REAL_PG_URL } from "./helpers/pg-real";

const stream = randomUUID();
const base = { seq: "9007199254740999", last_id: randomUUID() };
const at = "2026-02-12T09:15:03.024Z";
function journal(...input: [Receipt["kind"], string][]): Journal {
  let head: Journal["head"] = base;
  const events = input.map(([kind, subject]) => {
    const previous = head.last_id;
    head = { seq: String(BigInt(head.seq) + 1n), last_id: randomUUID() };
    return { stream, seq: head.seq, previous, operation: head.last_id, kind, subject, recorded_at: at };
  });
  return { stream, base, head, events };
}

describe("erasure export", () => {
  it("verifies a committed prefix, exact bigint sequences and the branch at the cursor", () => {
    const log = journal(["access", randomUUID()], ["delete-post", randomUUID()]);
    const row = log.events[0];
    const verified = readJournal(JSON.stringify(log));
    expect(pendingReceipts(verified, { stream, seq: row.seq, last_id: row.operation })).toEqual([log.events[1]]);
    expect(pendingReceipts(verified, { stream, ...log.head })).toEqual([]);
    expect(() => pendingReceipts(verified, { stream, seq: row.seq, last_id: randomUUID() })).toThrow();
    expect(() => pendingReceipts(verified, { stream: randomUUID(), ...base })).toThrow();
    expect(() => pendingReceipts(verified, { stream, ...base, seq: "1" })).toThrow();
  });
  it("rejects gaps, splicing, duplicates and malformed records even in a committed prefix", () => {
    const log = journal(["withdraw", randomUUID()], ["delete-post", randomUUID()]);
    const [a, b] = log.events;
    for (const bad of [
      { ...log, events: [b] }, { ...log, events: [a] }, { ...log, events: [b, a] },
      { ...log, head: { ...log.head, last_id: randomUUID() } },
      { ...log, head: { ...log.head, last_id: a.operation }, events: [a, { ...b, operation: a.operation }] },
      ...[{ stream: randomUUID() }, { seq: 1 }, { seq: "01" }, { previous: randomUUID() },
        { subject: "" }, { kind: "unknown" }, { recorded_at: "invalid" }, { account: "unexpected" }]
        .map(fields => ({ ...log, events: [{ ...a, ...fields }, b] })),
    ]) expect(() => readJournal(JSON.stringify(bad))).toThrow();
  });
});

function run(url: string, data: Journal, applied?: number) {
  const cli = spawnSync(process.execPath, ["--import", "tsx", "scripts/replay-erasure.ts"], {
    input: JSON.stringify(data), encoding: "utf8", timeout: 20000,
    env: { NODE_ENV: "test", TOMOLA_REPLAY_DATABASE_URL: url },
  });
  expect(cli.error).toBeUndefined();
  if (applied === undefined) {
    expect(cli.status).toBe(1);
    expect(cli.stdout).toBe("");
    expect(cli.stderr).not.toContain(stream);
    expect(cli.stderr).not.toContain(data.events[0].subject);
  } else {
    expect(cli.status, cli.stderr).toBe(0);
    expect(cli.stderr).toBe("");
    expect(JSON.parse(cli.stdout)).toEqual({ events: data.events.length, applied });
  }
}

it.skipIf(!REAL_PG_URL)("replays only known erasures on a fenced restore and never advances across an unsafe decision", { tags: ["postgres"], timeout: 120_000 }, async context => {
  const server = new pg.Client({ connectionString: REAL_PG_URL });
  await server.connect();
  try {
    // Only administrators can connect to a restore with CONNECTION LIMIT 0.
    if (!(await server.query("select rolsuper from pg_roles where rolname=current_user")).rows[0].rolsuper) context.skip();
    const name = "tomola_replay_" + randomBytes(12).toString("hex");
    const url = new URL(REAL_PG_URL!);
    url.pathname = "/" + name;
    const dbUrl = url.toString();
    let client: pg.Client | undefined;
    const connect = async () => {
      const client = new pg.Client({ connectionString: dbUrl });
      await client.connect();
      return client;
    };
    await server.query(`create database ${name} connection limit 0`);
    try {
      await migrateDatabase({ kind: "pg", url: dbUrl });
      client = await connect();
      const db = drizzle({ client, schema });
      await addMember(db, "member", "offline_test");
      const ids = await db.insert(schema.entries).values(["history", "current", "delete", "purge", "other"].map(body => ({
        authorId: "member", lang: "en", kind: "topic", title: "Original", body, asksStance: true,
      }))).returning({ id: schema.entries.id });
      const [history, current, remove, purge, other] = ids.map(row => row.id);
      for (const id of [history, purge]) {
        await client.query("insert into entry_revisions(entry_id,title,body,editor_id) select id,title,body,author_id from entries where id=$1", [id]);
        await client.query("update entries set body='edited',mention_revision=1 where id=$1", [id]);
      }
      // Minimal offline contract. The journal service is absent.
      await client.query(`
        create schema erasure;
        create table erasure.cursor(singleton boolean default true, stream uuid, seq bigint, last_id uuid, origin oid, cluster_id bigint);
        create table erasure.targets(category text, local_key jsonb, subject uuid unique default gen_random_uuid());
        insert into erasure.targets(category,local_key) select 'post',jsonb_build_array(id) from entries;
        create function erasure.end_stance() returns trigger language plpgsql as $$
        begin delete from erasure.targets where category = 'stance' and local_key=jsonb_build_array(old.question_id,old.user_id); return null; end $$;
        create trigger end_stance after delete on stance_changes for each row execute function erasure.end_stance();
        create table erasure.protection as select 'public.stance_changes' as relation_name, 'end_stance' as trigger_name, 'erasure.end_stance()' as target_function;
      `);
      await client.query("insert into erasure.cursor(stream,seq,last_id,origin,cluster_id) values ($1,$2,$3,1,1)", [stream, base.seq, base.last_id]);
      for (const questionId of [other, history]) {
        await db.insert(schema.stances).values({ questionId, position: "agree", userId: "member", area: "ja", version: 1 });
        await db.insert(schema.stanceChanges).values({ questionId, toPosition: "agree", userId: "member", area: "ja" });
        await client.query("insert into erasure.targets(category, local_key) values ('stance',jsonb_build_array($1::bigint,'member'))", [questionId]);
      }
      const target = async (entry: number, category = "post") => (await client!.query(
        "select subject from erasure.targets where category = $1 and local_key->>0 = $2", [category, entry])).rows[0].subject;
      const version = async (entry: number, live: boolean) => (await client!.query(
        "select version_id from revision_control.entry_versions where entry_id = $1 and (history_id is null) = $2", [entry, live])).rows[0].version_id;
      const log = journal(["withdraw", await version(history, false)], ["change-source", await target(current)],
        ["withdraw", await version(current, true)], ["delete-post", await target(remove)],
        ["delete-post", await target(purge)], ["purge-post", await target(purge)], ["withdraw", await version(purge, true)],
        ["erase-stance", await target(history, "stance")]);
      const attempt: [Receipt["kind"], string] = ["delete-post", await target(other)];
      const ambiguous = journal(attempt, ["change-source", await target(history)], ["withdraw", await version(history, true)]);
      const erase: [Receipt["kind"], string] = ["erase-stance", await target(history, "stance")];
      run(dbUrl, log); // another connection
      await server.query(`alter database ${name} connection limit -1`);
      await client.end();
      run(dbUrl, log); // unfenced
      await server.query(`alter database ${name} connection limit 0`);
      client = await connect();
      await client.query("update retention_hold set active=true");
      await client.end();
      run(dbUrl, log);
      client = await connect();
      await client.query("update retention_hold set active=false");
      await client.query("update entries set hidden_at=now() where id=$1", [remove]);
      await client.end();
      run(dbUrl, log);
      client = await connect();
      await client.query("update entries set hidden_at=null where id=$1", [remove]);
      await client.query("update erasure.cursor set cluster_id=(pg_control_system()).system_identifier,origin=(select oid from pg_database where datname=current_database())");
      await client.end();
      run(dbUrl, log); // renamed origin
      client = await connect();
      await client.query("update erasure.cursor set cluster_id=1");
      await client.query("insert into evidence.access(reviewer,cleaner) values (100,101)");
      await client.query("insert into evidence.withdrawn select id,entry_id,'{}'::jsonb from entry_revisions where entry_id=$1", [history]);
      await client.end();
      run(dbUrl, log);
      client = await connect();
      await client.query("delete from evidence.withdrawn");
      await client.end();
      run(dbUrl, ambiguous);
      run(dbUrl, journal(attempt, ["release", randomUUID()]));
      run(dbUrl, journal(["change-source", attempt[1]]));
      run(dbUrl, journal(attempt, ["leave-delete", randomUUID()]));
      run(dbUrl, journal(attempt, ["erase-stance", randomUUID()]));
      run(dbUrl, journal(attempt, attempt));
      run(dbUrl, journal(erase, erase)); // rollback the first erasure on the second failure
      run(dbUrl, log, log.events.length);
      run(dbUrl, log, 0);
      client = await connect();
      const post = async (id: number) => (await client!.query("select body,deleted_at from entries where id=$1", [id])).rows[0];
      expect(await post(history)).toEqual({ body: "edited", deleted_at: null });
      expect(await post(current)).toEqual({ body: "", deleted_at: new Date(at) });
      expect(await post(remove)).toEqual({ body: "delete", deleted_at: new Date(at) });
      expect(await post(purge)).toEqual({ body: "", deleted_at: new Date(at) });
      expect(await post(other)).toEqual({ body: "other", deleted_at: null });
      const revisions = (await client.query("select entry_id::int,body from entry_revisions order by entry_id")).rows;
      expect(revisions).toEqual([{ entry_id: history, body: "" }]);
      for (const table of ["stances", "stance_changes"]) {
        expect((await client.query(`select question_id::int from ${table}`)).rows).toEqual([{ question_id: other }]);
      }
      expect((await client.query("select seq::text,last_id from erasure.cursor")).rows).toEqual([log.head]);
    } finally {
      await client?.end();
      await server.query(`drop database ${name} with (force)`);
    }
  } finally {
    await server.end();
  }
});
