import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { confirmEmailChange, sendEmailChange } from "~/lib/auth/change-email.server";
import { lockEmailAddresses } from "~/lib/auth/email-address.server";
import { emailChanges, jobs, session, user } from "~/lib/db/schema";
import { SEND_EMAIL_CHANGE_NOTICE_JOB } from "~/lib/jobs/mail-kinds";
import { createMailer } from "~/lib/mail/mail.server";
import { createMemoryMailbox } from "~/lib/mail/transports.server";
import type { Db } from "~/lib/db/client.server";
import { addMember } from "./helpers/db";
import { holdTx, waitForLockWait } from "./helpers/pg-concurrency";
import { createScratchDb, REAL_PG_URL, type ScratchDb } from "./helpers/pg-real";

vi.mock("~/paraglide/messages.js", async () => ({ m: (await import("./helpers/messages-json")).jsonMessages() }));

async function requestChange(db: Db, userId: string, email: string) {
  const sessionId = `${userId}-session`;
  await addMember(db, userId, userId.replaceAll("-", "_"));
  await db.insert(session).values({ id: sessionId, token: sessionId, userId, reauthenticatedAt: new Date(),
    reauthenticationMethod: "email_code", expiresAt: new Date(Date.now() + 3_600_000) });
  const box = createMemoryMailbox();
  expect(await sendEmailChange(db, { userId, sessionId, email }, () => createMailer(box.transport, "test@example.com"))).toEqual({ kind: "ok" });
  const code = box.sent[0]?.text.match(/\b\d{3} \d{3}\b/)?.[0];
  if (!code) throw new Error("Expected a code in the test mailbox");
  return (from: Db, value = code) => confirmEmailChange(from, { userId, sessionId, code: value, push: null });
}

describe.skipIf(!REAL_PG_URL)("email address changes on separate PostgreSQL connections", { tags: ["postgres"] }, () => {
  let scratch: ScratchDb;
  beforeAll(async () => { scratch = await createScratchDb(); });
  afterAll(async () => { await scratch?.drop(); });

  it("commits only one owner, change record, and notice for a shared destination", async () => {
    const first = await scratch.open("first-email-change"), second = await scratch.open("second-email-change");
    const admin = await scratch.admin();
    const destination = "competing-destination@example.com";
    const changeOne = await requestChange(first, "quiet-first", destination);
    const changeTwo = await requestChange(second, "quiet-second", destination);
    const winner = holdTx(first, async tx => {
      await lockEmailAddresses(tx, [destination]);
      return changeOne(tx);
    });
    expect(await winner.ready).toEqual({ kind: "ok" });
    const losing = changeTwo(second).catch(error => error);
    try {
      await waitForLockWait(admin, "second-email-change");
      await winner.commit();
      expect(await losing).toEqual({ kind: "taken" });
      expect(await first.select().from(user).where(eq(user.email, destination))).toHaveLength(1);
      expect(await first.select().from(emailChanges)).toHaveLength(1);
      expect(await first.select().from(jobs).where(eq(jobs.kind, SEND_EMAIL_CHANGE_NOTICE_JOB))).toHaveLength(1);
    } finally {
      await winner.rollback();
      await losing;
    }
  });

  it("commits exactly five wrong attempts when two connections submit together", async () => {
    const first = await scratch.open("first-code-attempt"), second = await scratch.open("second-code-attempt");
    const change = await requestChange(first, "quiet-counting", "new-counted@example.com");
    const attempts = await Promise.all(Array.from({ length: 8 }, (_, index) => change(index % 2 === 0 ? first : second, "invalid")));
    expect(attempts.filter(result => result.kind === "wrong")).toHaveLength(5);
    expect(attempts.filter(result => result.kind === "limited")).toHaveLength(3);
    expect(await change(second)).toEqual({ kind: "limited" });
  });
});
