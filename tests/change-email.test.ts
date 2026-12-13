import { and, eq, like } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { confirmEmailChange, pendingEmailAddress, previousEmailHash, sendEmailChange } from "~/lib/auth/change-email.server";
import { emailChangeIdentifier, emailLoginIsCurrent, invalidatePendingEmailChange } from "~/lib/auth/login-method.server";
import { createAuth } from "~/lib/auth/auth.server";
import { deleteAccount } from "~/lib/account-delete.server";
import { account, emailChanges, jobs, profiles, rateLimits, session, suspendedEmailHashes, user, verification } from "~/lib/db/schema";
import { SEND_EMAIL_CHANGE_NOTICE_JOB } from "~/lib/jobs/mail-kinds";
import { createEmailChangeHandlers } from "~/lib/jobs/email-change-jobs.server";
import { createMailer } from "~/lib/mail/mail.server";
import { createMemoryMailbox } from "~/lib/mail/transports.server";
import { runRetentionCleanup } from "~/lib/retention.server";
import { suspendedEmailHash } from "~/lib/suspended-email.server";
import { addMember, createTestDb } from "./helpers/db";
import { deferred } from "./helpers/deferred";

vi.mock("~/paraglide/messages.js", async () => ({ m: (await import("./helpers/messages-json")).jsonMessages() }));
afterEach(() => vi.unstubAllEnvs());

const userId = "email-change-member";
const previous = "previous@example.com";
const next = "replacement@example.com";
const sessionId = "email-change-session";
const identity = { userId, sessionId };

async function arrange() {
  const db = await createTestDb();
  const mailbox = createMemoryMailbox();
  const mailer = () => createMailer(mailbox.transport, "Test <noreply@example.com>");
  await addMember(db, userId, "quiet_member", { email: previous });
  const addSession = (id: string) => db.insert(session).values({ id, token: id, userId, reauthenticationMethod: "email_code", reauthenticatedAt: new Date(), expiresAt: new Date(Date.now() + 3_600_000) });
  await addSession(sessionId);
  const send = (email = next, active = identity) => sendEmailChange(db, { ...active, email }, mailer);
  const code = () => {
    const digits = mailbox.sent.at(-1)?.text.match(/\b\d{3} \d{3}\b/)?.[0];
    if (!digits) throw new Error("Expected a confirmation code in the test mailbox");
    return digits;
  };
  const confirm = (value = code(), active = identity) => confirmEmailChange(db, { ...active, code: value, push: null });
  return { db, mailbox, mailer, addSession, send, code, confirm };
}

describe("member email changes", () => {
  it("keeps configured operator addresses out of both sides of a change", async () => {
    const { db, send, confirm } = await arrange();
    vi.stubEnv("OPERATOR_EMAILS", previous);
    expect(await send()).toEqual({ kind: "operator" });
    vi.stubEnv("OPERATOR_EMAILS", next);
    expect(await send()).toEqual({ kind: "unavailable" });
    vi.stubEnv("OPERATOR_EMAILS", "");
    expect(await send()).toEqual({ kind: "ok" });
    vi.stubEnv("OPERATOR_EMAILS", next);
    expect(await confirm()).toEqual({ kind: "unavailable" });
    vi.stubEnv("OPERATOR_EMAILS", "");
    expect(await confirm()).toEqual({ kind: "ok" });
    expect(await db.select({ email: user.email }).from(user).where(eq(user.id, userId))).toEqual([{ email: next }]);
  });

  it("keeps the daily failure budget across new addresses and sessions", async () => {
    const { db, addSession, send, confirm } = await arrange();
    for (let round = 0; round < 4; round++) {
      expect(await send(`round-${round}@example.com`)).toEqual({ kind: "ok" });
      for (let attempt = 0; attempt < 5; attempt++) expect(await confirm("invalid")).toEqual({ kind: "wrong" });
      expect(await confirm()).toEqual({ kind: "limited" });
    }
    const other = { userId, sessionId: "another-session" };
    await addSession(other.sessionId);
    expect(await send(next, other)).toEqual({ kind: "ok" });
    expect(await confirm(undefined, other)).toEqual({ kind: "limited" });
    expect(await db.select().from(emailChanges)).toHaveLength(0);
  });

  it("does not clear a newer request when the first delivery fails", async () => {
    const { db, send, confirm, mailbox } = await arrange();
    let fail!: () => void;
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    const old = sendEmailChange(db, { ...identity, email: "failed-delivery@example.com" }, () => ({
      ...createMailer(mailbox.transport, "Test <noreply@example.com>"),
      send: () => new Promise<void>((_, reject) => { fail = () => reject(new Error("Local delivery failed")); started(); }),
    }));
    await ready;
    try { expect(await send()).toEqual({ kind: "ok" }); }
    finally { fail(); }
    expect(await old).toEqual({ kind: "send_failed" });
    expect(await pendingEmailAddress(db, identity, previous)).toBe(next);
    expect(await confirm()).toEqual({ kind: "ok" });
  });

  it.each([false, true])("awaits decoy delivery, matching ordinary delivery (failure: %s)", async fails => {
    const { db, mailbox, mailer, send, confirm } = await arrange();
    const held = "held@example.com";
    const decoy = "decoy@example.com";
    vi.stubEnv("MAIL_DECOY_TO", decoy);
    await db.insert(suspendedEmailHashes).values({ hash: suspendedEmailHash(held), expiresAt: new Date(Date.now() + 60_000) });
    expect(await send()).toEqual({ kind: "ok" });
    const entered = deferred(), delivery = deferred();
    let settled = false;
    const result = sendEmailChange(db, { ...identity, email: held }, () => ({ ...mailer(), send: async message => {
      entered.resolve();
      await delivery.promise;
      await mailer().send(message);
    } })).finally(() => { settled = true; });
    try {
      await Promise.race([entered.promise, result]);
      expect(settled).toBe(false);
      expect(await pendingEmailAddress(db, identity, previous)).toBe(held);
    } finally {
      if (fails && !settled) delivery.reject(new Error("Local delivery failed"));
      else delivery.resolve();
      await result;
    }
    expect(await result).toEqual({ kind: fails ? "send_failed" : "ok" });
    if (fails) {
      expect(await pendingEmailAddress(db, identity, previous)).toBeNull();
      expect(mailbox.sent).toHaveLength(1);
    } else {
      const [ordinary, diverted] = mailbox.sent;
      expect(diverted?.to).toBe(decoy);
      expect(diverted.subject).toBe(ordinary.subject);
      expect(diverted.text.replace(/\b\d{3} \d{3}\b/, "<code>")).toBe(ordinary.text.replace(/\b\d{3} \d{3}\b/, "<code>"));
      expect(await confirm()).toEqual({ kind: "wrong" });
    }
  });

  it("fails closed for held addresses when the SMTP decoy is missing", async () => {
    const { db, mailbox, send } = await arrange();
    vi.stubEnv("MAIL_DECOY_TO", "");
    vi.stubEnv("SMTP_URL", "smtp://example.com:2525");
    await db.insert(suspendedEmailHashes).values({ hash: suspendedEmailHash(next), expiresAt: new Date(Date.now() + 60_000) });
    expect(await send()).toEqual({ kind: "send_failed" });
    expect(mailbox.sent).toHaveLength(0);
    expect(await pendingEmailAddress(db, identity, previous)).toBeNull();
  });

  it("shares the recipient limit across sessions without storing the address history hash", async () => {
    const { db, addSession, send } = await arrange();
    const other = { userId, sessionId: "recipient-limit-session" };
    await addSession(other.sessionId);
    expect(await send()).toEqual({ kind: "ok" });
    expect(await send(next.toUpperCase(), other)).toEqual({ kind: "ok" });
    expect(await send()).toEqual({ kind: "ok" });
    expect(await send(next, other)).toEqual({ kind: "limited" });
    const [counter] = await db.select().from(rateLimits).where(like(rateLimits.key, "email-change:recipient:%"));
    expect(counter.key).not.toContain(next);
    expect(counter.key).not.toContain(previousEmailHash(next));
  });

  it("uses live expiry, reauthentication, suspension, and login method state", async () => {
    const { db, send, confirm } = await arrange();
    expect(await send()).toEqual({ kind: "ok" });
    await db.update(verification).set({ expiresAt: new Date(0) }).where(eq(verification.id, emailChangeIdentifier(userId)));
    expect(await confirm()).toEqual({ kind: "expired" });
    expect(await send()).toEqual({ kind: "ok" });
    await db.update(profiles).set({ suspendedUntil: new Date(Date.now() + 86_400_000) }).where(eq(profiles.userId, userId));
    expect(await confirm()).toEqual({ kind: "suspended" });
    await db.update(profiles).set({ suspendedUntil: null, passkeyOnly: true }).where(eq(profiles.userId, userId));
    await expect(confirm()).rejects.toMatchObject({ code: "SESSION_NOT_FRESH" });
    await db.update(profiles).set({ passkeyOnly: false }).where(eq(profiles.userId, userId));
    await db.update(session).set({ reauthenticatedAt: new Date(0) }).where(eq(session.id, sessionId));
    await expect(confirm()).rejects.toMatchObject({ code: "SESSION_NOT_FRESH" });
    await db.update(session).set({ reauthenticatedAt: new Date() }).where(eq(session.id, sessionId));
    await invalidatePendingEmailChange(db, userId);
    expect(await confirm()).toEqual({ kind: "expired" });
  });

  it("preserves the active session and Google connection and delivers a private notice", async () => {
    const { db, mailbox, mailer, addSession, send, confirm } = await arrange();
    await addSession("other-device");
    await db.insert(account).values({ id: "google-connection", providerId: "google", accountId: "test-subject", userId });
    const auth = createAuth(db, { baseURL: "http://localhost:5173", secret: "synthetic-email-test-secret-000000000", sendMagicLink: async () => {} });
    await auth.api.signInMagicLink({ body: { email: previous }, headers: new Headers() });
    expect(await send()).toEqual({ kind: "ok" });
    expect(mailbox.sent[0].text.includes("https://")).toBe(false);
    expect(await confirm()).toEqual({ kind: "ok" });
    expect(await db.select({ id: session.id }).from(session).where(eq(session.userId, userId))).toEqual([{ id: sessionId }]);
    expect(await db.select({ id: account.id }).from(account).where(eq(account.userId, userId))).toEqual([{ id: "google-connection" }]);
    expect(await db.select({ oldHash: emailChanges.previousEmailHash }).from(emailChanges)).toEqual([{ oldHash: previousEmailHash(previous) }]);
    expect(await db.select().from(verification)).toHaveLength(0);
    const [job] = await db.select().from(jobs).where(eq(jobs.kind, SEND_EMAIL_CHANGE_NOTICE_JOB));
    await createEmailChangeHandlers(mailer)[SEND_EMAIL_CHANGE_NOTICE_JOB]!(job, { db, now: new Date(), signal: new AbortController().signal });
    const notice = mailbox.sent.find(mail => mail.to === previous);
    expect(!!notice).toBe(true);
    expect(notice?.text.includes(next)).toBe(false);
    expect(notice?.text.includes("quiet_member")).toBe(false);
    const [delivered] = await db.select().from(jobs).where(eq(jobs.id, job.id));
    expect(delivered.payload).not.toHaveProperty("to");
  });

  it("discards expired change hashes and leaves only the current address in a suspended departure hold", async () => {
    const { db, addSession, send, confirm } = await arrange();
    vi.stubEnv("OPERATOR_EMAILS", "");
    expect(await send()).toEqual({ kind: "ok" });
    expect(await confirm()).toEqual({ kind: "ok" });
    const [row] = await db.select().from(emailChanges);
    await db.insert(emailChanges).values({ ...row, id: "operator-audit-fixture", reason: "Confirmed in person", identityVerification: "Verified" });
    await runRetentionCleanup(db, new Date(row.expiresAt.getTime() + 1));
    expect(await db.select({ id: emailChanges.id, hash: emailChanges.previousEmailHash }).from(emailChanges))
      .toEqual([{ id: "operator-audit-fixture", hash: null }]);
    await db.insert(emailChanges).values({ ...row, id: "unexpired-fixture" });
    await addSession(sessionId);
    expect(await send("unconfirmed@example.com")).toEqual({ kind: "ok" });
    await addMember(db, "current-owner", "address_owner", { email: previous });
    await db.update(profiles).set({ suspendedUntil: new Date(Date.now() + 86_400_000) }).where(eq(profiles.userId, userId));
    await deleteAccount(db, userId, { confirmation: "quiet_member", posts: "keep", villages: {} });
    expect(await db.$count(verification, eq(verification.id, emailChangeIdentifier(userId)))).toBe(0);
    expect(await db.select().from(emailChanges).where(eq(emailChanges.userId, userId))).toHaveLength(0);
    expect(await db.select({ hash: suspendedEmailHashes.hash }).from(suspendedEmailHashes)).toEqual([{ hash: suspendedEmailHash(next) }]);
    expect(await db.select().from(user).where(and(eq(user.id, "current-owner"), eq(user.email, previous)))).toHaveLength(1);
  });
});

it("rejects an email login proof issued at the time of the address change", async () => {
  const { db, send, confirm } = await arrange();
  expect(await send()).toEqual({ kind: "ok" });
  expect(await confirm()).toEqual({ kind: "ok" });
  const [change] = await db.select().from(emailChanges).where(eq(emailChanges.userId, userId));
  expect(await emailLoginIsCurrent(db, userId, { email: next, issuedAt: change.changedAt })).toBe(false);
  expect(await emailLoginIsCurrent(db, userId, { email: next, issuedAt: new Date(change.changedAt.getTime() + 1) })).toBe(true);
});
