import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createAuth } from "~/lib/auth/auth.server";
import { withCredentialSession } from "~/lib/auth/credential-session.server";
import { deleteAccount } from "~/lib/account-delete.server";
import { createInvitation } from "~/lib/invitations.server";
import { confirmEmailChange, sendEmailChange } from "~/lib/auth/change-email.server";
import { lockEmailAddresses } from "~/lib/auth/email-address.server";
import { apiTokens, emailChanges, invitations, jobs, profiles, session, user } from "~/lib/db/schema";
import { SEND_EMAIL_CHANGE_NOTICE_JOB } from "~/lib/jobs/mail-kinds";
import { createMailer } from "~/lib/mail/mail.server";
import { createMemoryMailbox } from "~/lib/mail/transports.server";
import type { Db } from "~/lib/db/client.server";
import { reassignEmail } from "~/lib/auth/reassign-email.server";
import { registerPush } from "~/lib/push/subscriptions.server";
import { createApiToken } from "~/lib/tokens.server";
import { configurePush, identity, pushAuthorization, subscription } from "./helpers/push";
import { addMember } from "./helpers/db";
import { deferred } from "./helpers/deferred";
import { expectSettlesWithin, holdTx, waitForLockWait } from "./helpers/pg-concurrency";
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

async function issueLoginLink(db: Db, email: string) {
  let token = "";
  const auth = createAuth(db, { baseURL: "http://localhost:5173", secret: "synthetic-email-race-secret-000000000",
    sendMagicLink: async mail => { token = mail.token; } });
  await auth.api.signInMagicLink({ body: { email }, headers: new Headers() });
  const verify = () => auth.api.magicLinkVerify({ query: { token }, headers: new Headers(), asResponse: true });
  return { auth, verify };
}

describe.skipIf(!REAL_PG_URL)("email address changes on separate PostgreSQL connections", { tags: ["postgres"] }, () => {
  let scratch: ScratchDb;
  beforeAll(async () => { scratch = await createScratchDb(); });
  afterAll(async () => { await scratch?.drop(); });
  afterEach(async () => { vi.unstubAllEnvs(); await scratch.closeOpened(); });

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

  it("resolves an invited signup against the address owner committed by a concurrent reassignment", async () => {
    vi.stubEnv("OPERATOR_EMAILS", "signup-operator@example.com");
    const writer = await scratch.open("signup-reassignment"), reader = await scratch.open("invited-signup");
    const admin = await scratch.admin();
    const email = "invited-destination@example.com";
    await addMember(writer, "signup-operator", "quiet_signup_operator");
    await addMember(writer, "signup-target", "quiet_signup_target");
    const invitation = await createInvitation(writer, { email });
    let token = "";
    const auth = createAuth(reader, {
      baseURL: "http://localhost:5173", secret: "test-address-race-secret-00000000000",
      sendMagicLink: async mail => { token = mail.token; },
    });
    vi.stubEnv("BETTER_AUTH_SECRET", "test-address-race-secret-00000000000");
    await auth.api.signInMagicLink({ body: { email }, headers: new Headers() });
    const locked = deferred(), proceed = deferred();
    const address = holdTx(writer, async tx => {
      await lockEmailAddresses(tx, [email]);
      locked.resolve();
      await proceed.promise;
      return reassignEmail(tx, { operatorEmail: "signup-operator@example.com", handle: "quiet_signup_target",
        email, reason: "Account recovery", identityVerification: "Verified independently", apply: true });
    });
    await locked.promise;
    const signup = auth.api.magicLinkVerify({ query: { token }, headers: new Headers(), asResponse: true }).catch(error => error);
    try {
      await waitForLockWait(admin, "invited-signup");
      proceed.resolve();
      expect(await address.ready).toMatchObject({ applied: true });
      await address.commit();
      const response = await signup;
      expect(response).toBeInstanceOf(Response);
      expect((response as Response).headers.get("location")).toContain("INVITATION_REQUIRED");
      expect(await writer.select({ id: user.id }).from(user).where(eq(user.email, email))).toEqual([{ id: "signup-target" }]);
      const [unclaimed] = await writer.select().from(invitations).where(eq(invitations.id, invitation.id));
      expect(unclaimed.usedAt).toBeNull();
    } finally {
      proceed.resolve();
      await address.rollback();
      await signup;
    }
  });

  it.each(["previous", "destination"])("rejects an already consumed login link for the %s address after a change", async address => {
    const writer = await scratch.open("email-proof-change"), reader = await scratch.open("email-proof-login");
    const userId = `quiet-proof-${address}`;
    const destination = `new-proof-${address}@example.com`;
    const change = await requestChange(writer, userId, destination);
    const { auth, verify } = await issueLoginLink(reader, address === "previous" ? `${userId}@example.com` : destination);
    const adapter = (await auth.$context).internalAdapter;
    const findUserByEmail = adapter.findUserByEmail.bind(adapter);
    const reached = deferred(), resume = deferred();
    // Both links have been consumed here. Keep the old lookup result, or let
    // the destination lookup see its first owner after the address changes.
    const pause = vi.spyOn(adapter, "findUserByEmail").mockImplementation(async (...args) => {
      const found = address === "previous" ? findUserByEmail(...args) : null;
      if (found) await found;
      reached.resolve();
      await resume.promise;
      return found ?? findUserByEmail(...args);
    });
    const attempt = verify();
    try {
      await expectSettlesWithin(Promise.race([reached.promise, attempt.then(() => { throw new Error("Login finished before the address lookup"); })]), 5_000, "address lookup");
      expect(await change(writer)).toEqual({ kind: "ok" });
      resume.resolve();
      expect((await attempt).status).toBe(401);
      expect(await reader.select({ id: session.id }).from(session).where(eq(session.userId, userId))).toEqual([{ id: `${userId}-session` }]);
      // Fresh proof at the destination can still log in as the same member.
      const fresh = await issueLoginLink(reader, destination);
      expect((await fresh.verify()).status).toBe(200);
      expect(await reader.$count(session, eq(session.userId, userId))).toBe(2);
    } finally {
      resume.resolve();
      pause.mockRestore();
      await attempt;
    }
  });

  it("rechecks a suspended departure hold after waiting for deletion to commit", async () => {
    const writer = await scratch.open("suspended-departure"), reader = await scratch.open("waiting-email-change");
    const admin = await scratch.admin();
    const target = "suspended-departure@example.com";
    const change = await requestChange(reader, "quiet-changing", target);
    await addMember(writer, "departing-owner", "quiet_departure", { email: target });
    await writer.update(profiles).set({ suspendedUntil: new Date(Date.now() + 86_400_000) }).where(eq(profiles.userId, "departing-owner"));
    const departure = holdTx(writer, tx => deleteAccount(tx, "departing-owner", { confirmation: "quiet_departure", posts: "keep" }));
    await departure.ready;
    const confirmation = change(reader).catch(error => error);
    try {
      await waitForLockWait(admin, "waiting-email-change");
      await departure.commit();
      expect(await confirmation).toEqual({ kind: "unavailable" });
      expect(await reader.select().from(emailChanges).where(eq(emailChanges.userId, "quiet-changing"))).toHaveLength(0);
    } finally {
      await departure.rollback();
      await confirmation;
    }
  });

  it("requires a live session to register push after reassignment commits", async () => {
    vi.stubEnv("OPERATOR_EMAILS", "authorized-operator@example.com");
    configurePush();
    const writer = await scratch.open("reassignment-writer"), reader = await scratch.open("push-registration-reader");
    const admin = await scratch.admin();
    await addMember(writer, "authorized-operator", "quiet_operator");
    const userId = "reassigned-push-member";
    await addMember(writer, userId, "quiet_push_member");
    const authorization = await pushAuthorization(writer, userId);
    const changed = holdTx(writer, tx => reassignEmail(tx, {
      operatorEmail: "authorized-operator@example.com", handle: "quiet_push_member", email: "new-push-owner@example.com",
      reason: "Account recovery", identityVerification: "Verified in person", apply: true,
    }));
    await changed.ready;
    const registered = registerPush(reader, userId, identity(), subscription(), "", authorization).catch(error => error);
    try {
      await waitForLockWait(admin, "push-registration-reader");
      await changed.commit();
      expect(await registered).toMatchObject({ status: 401, code: "login" });
    } finally {
      await changed.rollback();
      await registered;
    }
  });

  it("refuses API token issuance from a session revoked by a concurrent reassignment", async () => {
    const writer = await scratch.open("token-reassignment"), reader = await scratch.open("stale-token-issuance");
    const admin = await scratch.admin();
    const operatorEmail = "token-operator@example.com";
    const userId = "reassigned-token-member";
    vi.stubEnv("OPERATOR_EMAILS", operatorEmail);
    await addMember(writer, "token-operator", "quiet_token_operator");
    await addMember(writer, userId, "quiet_token_member");
    const { auth, verify } = await issueLoginLink(writer, `${userId}@example.com`);
    const signedIn = await verify();
    expect(signedIn.status).toBe(200);
    const cookie = signedIn.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
    const request = new Request("http://localhost:5173/settings/tokens", { method: "POST", headers: { cookie } });
    const globals = globalThis as { __tomolaAuth?: Promise<typeof auth> };
    const previous = globals.__tomolaAuth;
    globals.__tomolaAuth = Promise.resolve(auth);
    const mint = () => withCredentialSession(reader, userId, request, "/settings/tokens", tx => createApiToken(tx, userId, { name: "Test reader", kind: "read" }));
    try {
      await mint();
      const changed = holdTx(writer, tx => reassignEmail(tx, { operatorEmail, handle: "quiet_token_member", email: "new-token-owner@example.com",
        reason: "Account recovery", identityVerification: "Verified in person", apply: true }));
      expect(await changed.ready).toMatchObject({ applied: true });
      const attempted = mint().catch(error => error);
      try {
        await waitForLockWait(admin, "stale-token-issuance");
        await changed.commit();
        const result = await attempted;
        expect(await reader.select({ revokedAt: apiTokens.revokedAt }).from(apiTokens).where(eq(apiTokens.userId, userId)))
          .toEqual([{ revokedAt: expect.any(Date) }]);
        expect(result).toMatchObject({ status: 302 });
      } finally {
        await changed.rollback();
        await attempted;
      }
    } finally {
      globals.__tomolaAuth = previous;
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
