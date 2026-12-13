import { and, eq } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";
import { createAuth } from "~/lib/auth/auth.server";
import { sendEmailChange } from "~/lib/auth/change-email.server";
import { emailChangeIdentifier } from "~/lib/auth/login-method.server";
import { account, apiTokens, emailChanges, jobs, oauthClient, oauthConsent, passkey, profiles, pushSubscriptions, session, user, verification } from "~/lib/db/schema";
import { SEND_EMAIL_REASSIGNMENT_NOTICE_JOB } from "~/lib/jobs/mail-kinds";
import { createApiToken } from "~/lib/tokens.server";
import { createMailer } from "~/lib/mail/mail.server";
import { createMemoryMailbox } from "~/lib/mail/transports.server";
import { registerPush } from "~/lib/push/subscriptions.server";
import { runReassignEmailCli } from "../scripts/reassign-email";
import { addMember, createTestDb } from "./helpers/db";
import { configurePush, identity, pushAuthorization, subscription } from "./helpers/push";

afterEach(() => vi.unstubAllEnvs());

it("previews, applies, and records a reassignment with complete credential revocation", async () => {
  const db = await createTestDb();
  const operatorEmail = "operator@example.com", previous = "original@example.com", next = "reassigned@example.com";
  const operatorId = "email-operator", userId = "operator-supported";
  vi.stubEnv("OPERATOR_EMAILS", operatorEmail);
  await addMember(db, operatorId, "quiet_operator", { email: operatorEmail });
  await addMember(db, userId, "quiet_account", { email: previous });
  const authorization = await pushAuthorization(db, userId);
  configurePush();
  const device = identity();
  await registerPush(db, userId, device, subscription(), "", authorization);
  await db.update(session).set({ reauthenticationMethod: "email_link", reauthenticatedAt: new Date() }).where(eq(session.id, authorization.sessionId));
  const mailbox = createMemoryMailbox();
  expect(await sendEmailChange(db, { userId, sessionId: authorization.sessionId, email: "pending@example.com" },
    () => createMailer(mailbox.transport, "sender@example.com"))).toEqual({ kind: "ok" });
  await db.update(profiles).set({ passkeyOnly: true }).where(eq(profiles.userId, userId));
  await db.insert(passkey).values({ id: "fixture-key", userId, credentialID: "fixture-key-id", publicKey: "fixture-key-value", counter: 0, deviceType: "multiDevice", backedUp: true });
  await db.insert(account).values({ id: "google-fixture", userId, providerId: "google", accountId: "fixture-subject" });
  await db.insert(oauthClient).values({ id: "client-fixture", clientId: "client-fixture", redirectUris: ["https://example.com/callback"] });
  await db.insert(oauthConsent).values({ id: "consent-fixture", clientId: "client-fixture", userId, scopes: ["read"], createdAt: new Date(), updatedAt: new Date() });
  await createApiToken(db, userId, { name: "Fixture", kind: "read" });
  const auth = createAuth(db, { baseURL: "http://localhost:5173", secret: "synthetic-email-reassign-secret-00000", sendMagicLink: async () => {} });
  for (const email of [previous, next]) await auth.api.signInMagicLink({ body: { email }, headers: new Headers() });

  const out = { log: vi.fn(), error: vi.fn(), warn: vi.fn(), write: vi.fn(async (_text: string) => {}) };
  const run = (args: string[]) => runReassignEmailCli(args, async () => db, out);
  const args = [operatorEmail, "quiet_account", next, "Account recovery", "In-person confirmation completed"];
  expect(await run(args)).toBe(0);
  expect(await db.select().from(emailChanges)).toHaveLength(0);
  expect(await db.select().from(session).where(eq(session.userId, userId))).toHaveLength(1);
  expect(await run([...args, "--apply"])).toBe(0);
  expect(await db.select({ email: user.email, verified: user.emailVerified }).from(user).where(eq(user.id, userId))).toEqual([{ email: next, verified: true }]);
  expect(await db.select({ passkeyOnly: profiles.passkeyOnly }).from(profiles).where(eq(profiles.userId, userId))).toEqual([{ passkeyOnly: false }]);
  expect(await db.select().from(session).where(eq(session.userId, userId))).toHaveLength(0);
  expect(await db.select().from(passkey).where(eq(passkey.userId, userId))).toHaveLength(0);
  expect(await db.select().from(account).where(eq(account.userId, userId))).toHaveLength(0);
  expect(await db.select().from(oauthConsent).where(eq(oauthConsent.userId, userId))).toHaveLength(0);
  expect(await db.select({ revokedAt: apiTokens.revokedAt }).from(apiTokens).where(eq(apiTokens.userId, userId))).toEqual([{ revokedAt: expect.any(Date) }]);
  expect(await db.select().from(pushSubscriptions).where(and(eq(pushSubscriptions.id, device.id), eq(pushSubscriptions.userId, userId))))
    .toMatchObject([{ endpoint: null, stoppedReason: "login_credentials_revoked" }]);
  expect(await db.select().from(verification).where(eq(verification.id, emailChangeIdentifier(userId)))).toHaveLength(0);
  expect((await db.select({ identifier: verification.identifier }).from(verification)).some(row => row.identifier.startsWith("magic-link:"))).toBe(false);
  expect(await db.select().from(emailChanges)).toMatchObject([{ userId, operatorId, reason: args[3], identityVerification: args[4] }]);
  const notices = await db.select({ payload: jobs.payload }).from(jobs).where(eq(jobs.kind, SEND_EMAIL_REASSIGNMENT_NOTICE_JOB));
  expect(notices).toEqual(expect.arrayContaining([
    { payload: expect.objectContaining({ to: previous, recipient: "previous" }) },
    { payload: expect.objectContaining({ to: next, recipient: "new" }) },
  ]));
  expect(await run(["find", previous])).toBe(0);
  expect(out.log).toHaveBeenCalledWith(expect.stringContaining("@quiet_account"));
  expect(await run([operatorEmail, "quiet_operator", previous, "Reason", "Checked", "--apply"])).toBe(1);
});
