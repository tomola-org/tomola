// Run with node --import tsx scripts/replay-erasure.ts < journal.json.
// Use a separate offline restore cluster, CONNECTION LIMIT 0 and a dedicated
// TOMOLA_REPLAY_DATABASE_URL. No cutover, grants or external connections.
import { randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import type { Tx } from "../app/lib/db/client.server";
import * as schema from "../app/lib/db/schema";
import { isDeletedIdentity } from "../app/lib/deleted-member";
import { softDeleteEntry } from "../app/lib/entries.server";
import { deleteEntryRevision } from "../app/lib/entry-history.server";
import { pruneNushiEntryCopies } from "../app/lib/nushi-retention.server";
import { PURGED_QUESTION_TITLE, RETENTION_BATCH_SIZE } from "../app/lib/retention";
import { deleteStanceRecord, loadOwnStances } from "../app/lib/stances.server";
import { cancelEntryJobs, purgeEntryDerivatives } from "../app/lib/translations.server";
import { check, pendingReceipts, readJournal, type Receipt } from "./replay-erasure-log";

async function checkIsolation(client: pg.Client, name: string) {
  const result = await client.query(`
    select 1 from pg_database d where d.datname = current_database() and d.datname = $1
      and d.datconnlimit = 0 and session_user = current_user and current_setting('session_replication_role') = 'origin'
      and not exists (select from pg_stat_activity where datid = d.oid and pid <> pg_backend_pid() and backend_type = 'client backend')
      and not exists (select from pg_prepared_xacts where database = d.datname)`, [name]);
  check(result.rowCount === 1);
}

async function lockRestore(client: pg.Client, name: string) {
  await client.query("set local search_path = pg_catalog, public, pg_temp");
  await checkIsolation(client, name);
  await client.query(`
    do $$
    declare t regclass;
    begin
      for t in select c.oid from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname in ('public', 'revision_control', 'evidence', 'erasure') and c.relkind in ('r','p') order by c.oid
      loop
        execute format('lock table %s in access exclusive mode nowait', t);
      end loop;
    end $$
  `);
  const cursor = await client.query(`
    select stream, seq::text, last_id, exists(select from evidence.access where singleton) as isolated from erasure.cursor
    where singleton and (cluster_id,origin) <> ((pg_control_system()).system_identifier,
      (select oid from pg_database where datname = current_database()))
      and exists (select from retention_hold where id = 1 and not active)
      and not exists (select from account_deletions where state in ('pending', 'failed'))
      and exists (select from erasure.protection)
      and not exists (select from erasure.protection p where not exists (
        select from pg_trigger t where t.tgrelid = p.relation_name::regclass and t.tgname = p.trigger_name
          and t.tgfoid = p.target_function::regprocedure))
      and not exists (select from pg_trigger where tgenabled not in ('O', 'A'))`);
  check(cursor.rowCount === 1);
  // Only select the storage mode used by the snapshot. Never switch roles
  // or call a privileged evidence reader or cleaner on the restore.
  if (cursor.rows[0].isolated) process.env.TOMOLA_REVIEW_EVIDENCE = "isolated";
  else delete process.env.TOMOLA_REVIEW_EVIDENCE;
  return cursor.rows[0];
}

type Post = { id: number; user: string; deleted: boolean; changes: boolean; remove?: Date; purge?: Date; current?: Date;
  history: Map<number, Date> };

function id(value: string) {
  check(Number.isSafeInteger(Number(value)) && Number(value) > 0);
  return Number(value);
}

async function checkedEntry(client: pg.Client, entry: number) {
  const result = await client.query(`
    select author_id, deleted_at, asks_stance from entries e where e.id = $1 and e.author_id is not null
      and not exists (select from entries t where t.id in (e.id, e.thread_id)
        and (t.hidden_at is not null or t.moderation_action_id is not null))
      and not exists (select from reports where entry_id in (e.id, e.thread_id) and status = 'open')
      and not exists (select from evidence.withdrawn w where w.entry_id in (e.id, e.thread_id))
      and not exists (select from entry_revisions r where r.entry_id in (e.id, e.thread_id)
        and (r.review_copy is not null or evidence.held(r.id, r.entry_id)))
      and not exists (select from moderation_actions a left join reports r on r.id = a.report_id
        where a.target_entry_id in (e.id, e.thread_id) or r.entry_id in (e.id, e.thread_id)
          or a.revision_id in (select id from entry_revisions where entry_id in (e.id, e.thread_id)))`, [entry]);
  check(result.rowCount === 1 && !isDeletedIdentity(result.rows[0].author_id));
  return result.rows[0];
}

// Resolve opaque subjects only inside the restore. Never infer a missing
// mapping from a reused numeric key, matching content or a later account.
async function prepare(client: pg.Client, events: Receipt[]) {
  const posts = new Map<number, Post>();
  const stances: { question: number; user: string }[] = [];
  for (const { kind, subject, recorded_at } of events) {
    if (kind === "erase-stance") {
      const pair = await client.query(`
        select local_key->>0 as question, local_key->>1 as member from erasure.targets
        where category = 'stance' and subject = $1 and local_key = jsonb_build_array((local_key->>0)::bigint, local_key->>1)`, [subject]);
      check(pair.rowCount === 1 && pair.rows[0].member && !isDeletedIdentity(pair.rows[0].member));
      const question = id(pair.rows[0].question);
      check((await checkedEntry(client, question)).asks_stance);
      stances.push({ question, user: pair.rows[0].member });
      continue;
    }
    check(["withdraw", "change-source", "delete-post", "purge-post"].includes(kind));
    const found = await client.query(kind === "withdraw"
      ? "select entry_id, history_id from revision_control.entry_versions where version_id = $1 and not erased"
      : "select local_key->>0 as entry_id from erasure.targets where category = 'post' and subject = $1 and local_key = jsonb_build_array((local_key->>0)::bigint)", [subject]);
    check(found.rowCount === 1);
    const entry = id(found.rows[0].entry_id);
    let post = posts.get(entry);
    if (!post) {
      const row = await checkedEntry(client, entry);
      post = { id: entry, user: row.author_id, deleted: !!row.deleted_at, changes: false, history: new Map() };
      posts.set(entry, post);
    }
    const at = new Date(recorded_at);
    if (kind === "change-source") {
      check(!post.deleted && !post.remove && !post.purge);
      post.changes = true;
    }
    if (kind === "delete-post") {
      check(!post.deleted && !post.remove);
      post.remove = at;
    }
    if (kind === "purge-post") {
      check((post.deleted || post.remove) && !post.purge);
      post.purge = at;
    }
    if (kind === "withdraw") {
      const history = found.rows[0].history_id;
      if (history === null) {
        check(!post.current);
        post.current = at;
      } else {
        const revision = id(history);
        check(!post.history.has(revision));
        post.history.set(revision, at);
      }
    }
  }
  for (const post of posts.values()) {
    check(!post.changes || post.current || post.remove || post.purge);
    check(!post.deleted || post.purge);
    // Clearing the restored current source marks every version as erased.
    // Preserve unrelated historical versions by refusing an ambiguous replay.
    if (post.current && !post.purge) {
      const retained = await client.query(`
        select from revision_control.entry_versions where entry_id = $1
          and history_id is not null and not erased and history_id <> all($2::bigint[]) limit 1`,
      [post.id, [...post.history.keys()]]);
      check(retained.rowCount === 0);
    }
  }
  return { posts, stances };
}

async function erasePost(tx: Tx, post: Post) {
  const { id, user, remove, purge, current } = post;
  // A full purge also produces withdrawal receipts for individual versions.
  if (!purge) {
    for (const [revision, at] of post.history) check((await deleteEntryRevision(tx, user, id, revision, at)).ok);
  }
  const now = remove ?? current;
  if (now && !post.deleted) check((await softDeleteEntry(tx, id, { now })).ok);
  const erase = purge ?? current;
  if (!erase) return;

  // Clear only this post. Running the scheduled retention sweep here would
  // affect unrelated posts and could leave this one behind a batch limit.
  if (post.deleted) {
    await purgeEntryDerivatives(tx, id, erase);
    await cancelEntryJobs(tx, id);
  }
  const { entries, entryRevisions, entryReferences, translationReports } = schema;
  await tx.update(entries).set({
    title: sql`case when asks_stance then ${PURGED_QUESTION_TITLE} else null end`,
    body: "", sourceHash: null, translationTerms: null, html: null, cardHtml: null, htmlVersion: 0,
  }).where(eq(entries.id, id));
  // Do not promote an earlier version or erase its text before the purge.
  if (purge) await tx.delete(entryRevisions).where(eq(entryRevisions.entryId, id));
  for (const table of [schema.entryMentionSnapshots, schema.memberSignatures, schema.entryMedia, schema.entryReadingCounts]) {
    await tx.delete(table).where(eq(table.entryId, id));
  }
  await tx.delete(entryReferences).where(eq(entryReferences.sourceEntryId, id));
  await tx.update(translationReports).set({ excerpt: "" }).where(eq(translationReports.entryId, id));
  while (await pruneNushiEntryCopies(tx, id, erase, RETENTION_BATCH_SIZE)) { /* drain this post */ }
}

async function replay(connectionString: string, input: string) {
  const url = new URL(connectionString);
  check(["postgres:", "postgresql:"].includes(url.protocol) && /^\/tomola_replay_[a-z0-9]{8,49}$/.test(url.pathname));
  const data = readJournal(input);
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 5000, statement_timeout: 30000 });
  try {
    await client.connect();
    const db = drizzle({ client, schema });
    return await db.transaction(async tx => {
      const name = url.pathname.slice(1);
      const cursor = await lockRestore(client, name);
      check((await client.query("select $1::text is json object with unique keys as valid", [input])).rows[0].valid);
      const pending = pendingReceipts(data, cursor);
      const { posts, stances } = await prepare(client, pending);
      for (const { question, user } of stances) {
        const state = (await loadOwnStances(tx, user, [question])).get(question);
        check(state);
        const result = await deleteStanceRecord(tx, user, question, state.stanceToken);
        check(result && result.stances + result.changes > 0);
      }
      for (const post of posts.values()) await erasePost(tx, post);
      for (const event of pending) {
        if (event.kind === "withdraw") check((await client.query(
          "select from revision_control.entry_versions where version_id = $1 and erased", [event.subject])).rowCount === 1);
        if (event.kind === "erase-stance") check((await client.query(
          "select from erasure.targets where subject = $1", [event.subject])).rowCount === 0);
      }
      if (posts.size) check((await client.query(
        "select from evidence.withdrawn where entry_id = any($1::bigint[])", [[...posts.keys()]])).rowCount === 0);
      if (pending.length) check((await client.query(`
        update erasure.cursor set seq = $1, last_id = $2
        where singleton and stream = $3 and seq = $4 and last_id = $5`,
      [data.head.seq, data.head.last_id, data.stream, cursor.seq, cursor.last_id])).rowCount === 1);
      await client.query("select pg_stat_clear_snapshot()");
      await checkIsolation(client, name);
      return { events: data.events.length, applied: pending.length };
    });
  } finally {
    await client.end();
  }
}

async function main() {
  check(process.argv.length === 2 && process.env.TOMOLA_REPLAY_DATABASE_URL);
  // Stance tokens are compared only inside this process. Never load site keys.
  process.env.BETTER_AUTH_SECRET = randomBytes(32).toString("hex");
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    check(bytes <= 64 * 1024 * 1024);
    chunks.push(chunk);
  }
  const input = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  console.log(JSON.stringify(await replay(process.env.TOMOLA_REPLAY_DATABASE_URL, input)));
}

main().catch(() => {
  console.error("Erasure replay failed. Keep the restore isolated.");
  process.exitCode = 1;
});
