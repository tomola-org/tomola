import { createInterface } from "node:readline";
import { and, count, eq, gte, lt, sql, sum } from "drizzle-orm";
import { z } from "zod";
import { closeDb, openDb, resolveDbConfig, type Db } from "../app/lib/db/client.server";
import { llmUsage } from "../app/lib/db/schema";
import { MISSING_USAGE_PREFIX } from "../app/lib/llm/missing-usage.server";
import { monthRangeUtc } from "../app/lib/llm/usage.server";
import { cliOutput, isMain, runCli, type CliOutput } from "./cli";

const month = z.string().regex(/^[1-9]\d{3}-(0[1-9]|1[0-2])$/);
const engine = z.enum(["gemini", "claude"]);
const model = z.string().min(1).refine(value => value === value.trim());
const marker = z.strictObject({ id: z.int().positive(), month, engine, model });
const args = z.tuple([month, engine, model, z.string().regex(/^\d{1,10}(\.\d{1,6})?$/), z.literal("--events").optional()]);

type Scope = Pick<z.infer<typeof marker>, "month" | "engine" | "model">;

async function observedFailures(lines: AsyncIterable<string>, scope: Scope): Promise<number> {
  const ids = new Set<number>();
  for await (const raw of lines) {
    // Archived Docker logs include an RFC3339Nano prefix.
    const line = raw.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z /, "");
    if (!line.startsWith(MISSING_USAGE_PREFIX)) continue;
    let event;
    try {
      event = marker.parse(JSON.parse(line.slice(MISSING_USAGE_PREFIX.length)));
    } catch {
      throw new Error("Invalid missing-usage record");
    }
    if (event.month === scope.month && event.engine === scope.engine && event.model === scope.model) ids.add(event.id);
  }
  return ids.size;
}

// Positive zero-token amounts include reservations finalized after a timeout.
// They are already in the ledger amount; a log observation must never be added to it.
async function totals(db: Db, scope: Scope) {
  const { start, end } = monthRangeUtc(new Date(scope.month + "-01T00:00:00Z"));
  const rows = await db.select({
    reserved: llmUsage.reserved,
    calls: count(),
    cost: sum(llmUsage.costUsdMicro),
    zeroTokenCost: sql<string>`sum(case when ${llmUsage.inputTokens} = 0 and ${llmUsage.outputTokens} = 0 then ${llmUsage.costUsdMicro} else 0 end)`,
  }).from(llmUsage).where(and(
    eq(llmUsage.engine, scope.engine), eq(llmUsage.model, scope.model),
    gte(llmUsage.createdAt, start), lt(llmUsage.createdAt, end),
  )).groupBy(llmUsage.reserved);
  const settled = rows.find(row => !row.reserved);
  const pending = rows.find(row => row.reserved);
  return {
    ledgerCalls: settled?.calls ?? 0,
    ledgerMicroUsd: Number(settled?.cost ?? 0),
    zeroTokenMicroUsd: Number(settled?.zeroTokenCost ?? 0),
    pendingCalls: pending?.calls ?? 0,
    pendingMicroUsd: Number(pending?.cost ?? 0),
  };
}

async function connect() {
  const config = resolveDbConfig();
  if (config.kind !== "pg") throw new Error("Reconciliation requires a PostgreSQL database");
  return openDb(config, { migrate: false });
}

export async function runReconciliation(
  argv: string[], open = connect, output: CliOutput = cliOutput,
  events = (): AsyncIterable<string> => createInterface({ input: process.stdin, crlfDelay: Infinity }),
): Promise<number> {
  const parsed = args.safeParse(argv);
  if (!parsed.success) {
    output.error("usage: reconcile-llm-usage.ts YYYY-MM gemini|claude MODEL BILLED_USD [--events]");
    return 1;
  }
  const [month, engine, model, usd, includeEvents] = parsed.data;
  const scope = { month, engine, model };
  const [whole, fraction = ""] = usd.split(".");
  const billedMicroUsd = Number(whole + fraction.padEnd(6, "0"));
  if (!Number.isSafeInteger(billedMicroUsd)) throw new Error("Billed amount is out of range");
  const observedFailuresWithoutUsage = includeEvents ? await observedFailures(events(), scope) : null;
  const db = await open();
  try {
    const ledger = await totals(db, scope);
    if (!Object.values(ledger).every(Number.isSafeInteger)) throw new Error("Ledger total is out of range");
    const differenceMicroUsd = billedMicroUsd - ledger.ledgerMicroUsd;
    await output.write(JSON.stringify({ ...scope, ...ledger, billedMicroUsd, differenceMicroUsd, observedFailuresWithoutUsage }) + "\n");
    return 0;
  } finally {
    await closeDb(db);
  }
}

if (isMain(import.meta.url)) process.exit(await runCli(() => runReconciliation(process.argv.slice(2))));
