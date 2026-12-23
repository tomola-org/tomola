import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";
import type pg from "pg";
import { invitations, rateLimits } from "~/lib/db/schema";
import { createOperatorInvitations } from "~/lib/operator-invitations.server";
import { hitRateLimit, MEMBER_RATE_LIMITS } from "~/lib/rate-limit.server";
import * as mail from "~/lib/mail/mail.server";
import { addMember } from "./helpers/db";
import { createScratchDb, REAL_PG_URL, type ScratchDb } from "./helpers/pg-real";
import { expectPending, holdTx, waitForLockWait } from "./helpers/pg-concurrency";

describe.skipIf(!REAL_PG_URL)("operator invitation allowance on PostgreSQL", { tags: ["postgres"] }, () => {
  let scratch: ScratchDb, admin: pg.Client;
  beforeAll(async () => { scratch = await createScratchDb(); admin = await scratch.admin(); }, 60000);
  afterEach(async () => { vi.restoreAllMocks(); await scratch.closeOpened(); });
  afterAll(async () => { await scratch?.drop(); });

  it("locks overlapping recipients across operators and spends and sends once per address", async () => {
    const send = vi.spyOn(mail, "sendMail").mockResolvedValue(undefined);
    const first = await scratch.open("operator-first"), second = await scratch.open("operator-second");
    const a = { id: "issuer_a", email: "issuer_a@example.com" };
    const b = { id: "issuer_b", email: "issuer_b@example.com" };
    for (const actor of [a, b]) await addMember(first, actor.id, actor.id);
    const emails = ["shared_a@example.com", "shared_b@example.com"];
    const input = { villageId: null, note: "", locale: "en" as const, sendEmail: true };
    const held = holdTx(first, tx => createOperatorInvitations(tx, a, { ...input, emails }));
    expect(await held.ready).toMatchObject({ error: null });
    const waiting = createOperatorInvitations(second, b, { ...input, emails: [emails[1].toUpperCase(), emails[0]] });
    try {
      await waitForLockWait(admin, "operator-second");
      await expectPending(waiting);
    } finally { await held.commit(); }
    expect(await waiting).toMatchObject({ error: null, results: [{ status: "existing" }, { status: "existing" }] });
    const issued = await first.select().from(invitations).where(inArray(invitations.email, emails));
    expect(issued.map(row => row.email).sort()).toEqual(emails);
    expect(send.mock.calls.map(([message]) => message.to)).toEqual(emails);
    const keys = [a, b].map(actor => `member:invitation:${actor.id}`);
    expect(await first.select().from(rateLimits).where(inArray(rateLimits.key, keys))).toMatchObject([{ key: keys[0], count: 2 }]);
  });

  it("serializes concurrent batches and refuses the whole second batch when the remainder is too small", async () => {
    const first = await scratch.open("bulk-first"), second = await scratch.open("bulk-second");
    const actor = { id: "bulk_race", email: "bulk_race@example.com" };
    await addMember(first, actor.id, actor.id);
    await hitRateLimit(first, { key: `member:invitation:${actor.id}`, ...MEMBER_RATE_LIMITS.invitation, cost: 17 });
    const input = { villageId: null, note: "", locale: "en" as const, sendEmail: false };
    const held = holdTx(first, tx => createOperatorInvitations(tx, actor, { ...input, emails: ["bulk_race_a@example.com", "bulk_race_b@example.com"] }));
    expect(await held.ready).toMatchObject({ error: null });
    const waiting = createOperatorInvitations(second, actor, { ...input, emails: ["bulk_race_c@example.com", "bulk_race_d@example.com"] });
    try {
      await waitForLockWait(admin, "bulk-second");
      await expectPending(waiting);
    } finally { await held.commit(); }
    expect(await waiting).toMatchObject({ error: "rate_limited", eligibleCount: 2, rate: { remaining: 1 } });
    expect(await first.select().from(invitations).where(eq(invitations.createdBy, actor.id))).toHaveLength(2);
    expect((await first.select().from(rateLimits).where(eq(rateLimits.key, `member:invitation:${actor.id}`)))[0].count).toBe(19);
  });
});
