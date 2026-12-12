import { afterEach, expect, it, vi } from "vitest";
import { llmUsage } from "~/lib/db/schema";
import { LlmError } from "~/lib/llm/errors.server";
import { meteredEngine } from "~/lib/llm/metering.server";
import { MISSING_USAGE_PREFIX } from "~/lib/llm/missing-usage.server";
import { finalizeExpiredReservations, reserveUsage } from "~/lib/llm/usage.server";
import { runReconciliation } from "../scripts/reconcile-llm-usage";
import { captureCli } from "./helpers/cli";
import { createTestDb } from "./helpers/db";

const now = new Date("2026-10-15T12:00:00Z");
const scope = { engine: "claude", model: "claude-haiku-4-5" } as const;
const request = { ...scope, purpose: "translate", role: "primary", now } as const;
const args = ["2026-10", scope.engine, scope.model, "0.000103"];
const prompt = { system: "sensitive system text", user: "sensitive member text", maxOutputTokens: 32 };
afterEach(() => { vi.restoreAllMocks(); });

it("compares one model and UTC month, separating outstanding reservations and charges without tokens", async () => {
  const db = await createTestDb();
  const row = { ...scope, purpose: "translate", inputTokens: 7, costUsdMicro: 10, createdAt: now } as const;
  await db.insert(llmUsage).values([
    { ...row, createdAt: new Date("2026-09-30T23:59:59.999Z") },
    { ...row, createdAt: new Date("2026-10-01T00:00:00Z") },
    { ...row, createdAt: new Date("2026-10-31T23:59:59.999Z"), purpose: "ask", costUsdMicro: 70 },
    { ...row, createdAt: new Date("2026-11-01T00:00:00Z") },
    { ...row, model: "another-model" },
    { ...row, engine: "gemini" },
  ]);
  await reserveUsage(db, { ...request, estimateMicro: 33 });
  const later = new Date(now.getTime() + 11 * 60_000);
  await finalizeExpiredReservations(db, later);
  await reserveUsage(db, { ...request, now: later, estimateMicro: 47 });
  const before = await db.select().from(llmUsage).orderBy(llmUsage.id);
  const result = await captureCli(out => runReconciliation(args, async () => db, out));
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    ledgerCalls: 3, ledgerMicroUsd: 113, pendingCalls: 1, pendingMicroUsd: 47,
    zeroTokenMicroUsd: 33, billedMicroUsd: 103, differenceMicroUsd: -10, observedFailuresWithoutUsage: null,
  });
  expect(await db.select().from(llmUsage).orderBy(llmUsage.id)).toEqual(before);
});

it("counts failed attempts observed in the log without billing them or exposing call contents", async () => {
  const db = await createTestDb();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const call = meteredEngine(db, { purpose: "translate", now });
  const failure = new Error("sensitive provider response");
  const complete = vi.fn(async () => { throw failure; });
  await expect(call.complete({ ...scope, complete }, prompt, async () => { throw failure; })).rejects.toBe(failure);
  expect(complete).not.toHaveBeenCalled();
  const noKey = new LlmError("config", "no key");
  await expect(call.complete({ ...scope, complete: async () => { throw noKey; } }, prompt)).rejects.toBe(noKey);
  const charged = new LlmError("truncated", "charged", { inputTokens: 10, outputTokens: 2 });
  await expect(call.complete({ ...scope, complete: async () => { throw charged; } }, prompt)).rejects.toBe(charged);
  expect(warn).not.toHaveBeenCalled();
  await expect(call.complete({ ...scope, complete }, prompt)).rejects.toBe(failure);
  await expect(call.complete({ ...scope, complete }, prompt)).rejects.toBe(failure);
  expect(warn).toHaveBeenCalledTimes(2);
  const lines = warn.mock.calls.map(([line]) => String(line));
  expect(lines.join("")).not.toContain("sensitive");
  const result = await captureCli(out => runReconciliation([...args, "--events"], async () => db, out, async function* () {
    yield "unrelated log line";
    yield lines[0];
    yield "2026-10-15T12:00:00.123456789Z " + lines[1];
    yield lines[0];
    const other = JSON.parse(lines[0].slice(MISSING_USAGE_PREFIX.length));
    yield MISSING_USAGE_PREFIX + JSON.stringify({ ...other, id: 100, month: "2026-09" });
    yield MISSING_USAGE_PREFIX + JSON.stringify({ ...other, id: 101, model: "another-model" });
    yield MISSING_USAGE_PREFIX + JSON.stringify({ ...other, id: 102, engine: "gemini" });
  }));
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    ledgerCalls: 1, ledgerMicroUsd: 20, pendingCalls: 0, differenceMicroUsd: 83, observedFailuresWithoutUsage: 2,
  });
  expect(await db.select().from(llmUsage)).toMatchObject([{ costUsdMicro: 20, reserved: false }]);
});

it("rejects malformed inputs without opening the database or echoing the log", async () => {
  const open = vi.fn(async () => { throw new Error("unexpected database access"); });
  for (const argv of [
    [], ["2026-13", ...args.slice(1)], ["2026-10", "fake", "test", "0"],
    ...["-1", "0.0000001", "1e2", "NaN", "9007199254.740992"].map(amount => [...args.slice(0, 3), amount]),
    [...args, "--other"],
  ]) {
    const result = await captureCli(out => runReconciliation(argv, open, out));
    expect(result.status).toBe(1);
  }
  const malformed = await captureCli(out => runReconciliation([...args, "--events"], open, out,
    async function* () { yield MISSING_USAGE_PREFIX + "sensitive text"; }));
  expect(malformed.status).toBe(1);
  expect(malformed.stderr).not.toContain("sensitive text");
  expect(open).not.toHaveBeenCalled();
});
