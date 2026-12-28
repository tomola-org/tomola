import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { jobDefinitions } from "~/lib/jobs/definitions.server";
import { createTestDb } from "./helpers/db";
import inventory from "./helpers/retention-inventory.json";

// Review new stored data for ownership and erasure before assigning a group.
// Include SQL-only relations, which aren't part of the query builder's model.
it("covers physical columns and job payloads with explicit retention rules", async () => {
  const db = await createTestDb();
  const tables: Record<string, string> = {};
  const jobs: Record<string, string> = {};
  for (const group of Object.values(inventory)) {
    expect(group.rule).toBeTruthy();
    for (const [table, columns] of Object.entries(group.tables)) {
      expect(tables).not.toHaveProperty([table]);
      tables[table] = columns;
    }
    if ("jobs" in group) Object.assign(jobs, group.jobs);
  }
  const { rows } = await db.execute(sql`
    select n.nspname || '.' || c.relname as name, a.attname as field
    from pg_catalog.pg_class c join pg_catalog.pg_namespace n on c.relnamespace = n.oid
    join pg_catalog.pg_attribute a on c.oid = a.attrelid
    where c.relkind in ('r','p','m') and a.attnum > 0 and not a.attisdropped
      and n.nspname not in ('drizzle','information_schema','pg_catalog') and n.nspname !~ '^pg_'
  `) as { rows: { name: string; field: string }[] };
  const columns: Record<string, string[]> = {};
  for (const { name, field } of rows) (columns[name] ??= []).push(field);
  expect(Object.fromEntries(Object.entries(columns).map(([k, v]) => [k, v.sort().join(" ")]))).toEqual(tables);
  expect(Object.fromEntries(Object.entries(jobDefinitions)
    .map(([k, v]) => [k, Object.keys(v.schema.shape).sort().join(" ")]))).toEqual(jobs);
});
