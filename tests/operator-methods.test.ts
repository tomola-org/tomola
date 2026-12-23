import { eq } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";
import { manageMemberLoginMethods, passkeyRegistrationOptions, removeOwnPasskey } from "~/lib/auth/passkeys.server";
import { loginManagementSession } from "~/lib/auth/session.server";
import { account, passkey, profiles, session } from "~/lib/db/schema";
import { lockSigningMember } from "~/lib/signing.server";
import { loader as settings } from "~/routes/settings";
import { setupRouteHarness } from "./helpers/route-harness";
import { signingCredential } from "./helpers/signing";

afterEach(() => vi.unstubAllEnvs());

it("blocks email enrollment even at zero keys, then protects established methods", async () => {
  const h = await setupRouteHarness();
  try {
    const as = "listed";
    const userId = await h.signIn(as);
    vi.stubEnv("OPERATOR_EMAILS", "listed@example.com");
    const request = () => h.request("/settings", { as });
    const id = await loginManagementSession(request());
    expect(await settings(h.args(request()))).toMatchObject({ login: { fresh: false, operatorLimits: { unavailable: true } } });
    for (const method of ["email_link", "email_code"]) {
      await h.db.update(session).set({ reauthenticationMethod: method });
      await expect(passkeyRegistrationOptions(h.db, userId, id, "")).rejects.toMatchObject({ code: "SESSION_NOT_FRESH" });
    }
    const key = await signingCredential(h.db, userId);
    await signingCredential(h.db, userId);
    const remove = () => h.db.transaction(async tx => {
      await lockSigningMember(tx, userId);
      return removeOwnPasskey(tx, userId, key.id, id);
    });
    await expect(remove()).rejects.toMatchObject({ code: "SESSION_NOT_FRESH" });
    await expect(passkeyRegistrationOptions(h.db, userId, id, "")).rejects.toMatchObject({ code: "SESSION_NOT_FRESH" });
    await h.signIn("other", { email: "listed@example.com", profile: false });
    await h.db.update(session).set({ reauthenticationMethod: "passkey" });
    expect(await remove()).toEqual({ ok: true });
    expect(await h.db.$count(passkey)).toBe(1);
    const cleared = { reauthenticatedAt: null, reauthenticationMethod: null };
    expect(await h.db.select().from(session)).toMatchObject([cleared, cleared]);
    expect(await settings(h.args(request()))).toMatchObject({ login: { operatorLimits: { keepPasskey: true } } });
  } finally { h.restore(); }
});

it("counts only usable methods for operator maintenance and leaves ordinary member evidence intact", async () => {
  const h = await setupRouteHarness();
  try {
    const operator = { id: await h.signIn("manager"), email: "manager@example.com" };
    const id = await h.signIn("listed", { passkey: true });
    const ordinary = await h.signIn("ordinary", { passkey: true });
    vi.stubEnv("OPERATOR_EMAILS", "manager@example.com,listed@example.com");
    await h.db.insert(account).values({ id: "linked", userId: id, providerId: "google", accountId: "fixture" });
    const remove = () => manageMemberLoginMethods(h.db, operator, id, { kind: "remove-all-passkeys" });
    vi.stubEnv("GOOGLE_LOGIN", "");
    await expect(remove()).rejects.toMatchObject({ code: "operator_last_method" });
    vi.stubEnv("GOOGLE_LOGIN", "1");
    vi.stubEnv("GOOGLE_CLIENT_ID", "fixture-client");
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "fixture-secret");
    await h.db.update(profiles).set({ passkeyOnly: true }).where(eq(profiles.userId, id));
    await expect(remove()).rejects.toMatchObject({ code: "last_passkey" });
    await h.db.update(profiles).set({ passkeyOnly: false }).where(eq(profiles.userId, id));
    await remove();
    await expect(manageMemberLoginMethods(h.db, operator, id, { kind: "unlink-google" })).rejects.toMatchObject({ code: "operator_last_method" });
    expect(await h.db.select().from(session).where(eq(session.userId, id))).toMatchObject([{ reauthenticatedAt: null, reauthenticationMethod: null }]);
    await manageMemberLoginMethods(h.db, operator, ordinary, { kind: "remove-all-passkeys" });
    expect(await h.db.select().from(session).where(eq(session.userId, ordinary))).toMatchObject([{ reauthenticationMethod: "passkey" }]);
  } finally { h.restore(); }
});
