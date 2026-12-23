import { eq } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";
import { hasOperatorAccess, readSessionEvidence } from "~/lib/auth/login-reauthentication.server";
import { getMemberScope, getRequestViewer, loginManagementSession } from "~/lib/auth/session.server";
import { session } from "~/lib/db/schema";
import { DAY_MS, RETENTION } from "~/lib/retention";
import { grantModerator, inScope } from "~/lib/roles.server";
import { setupRouteHarness } from "./helpers/route-harness";

afterEach(() => vi.unstubAllEnvs());

it("binds operator access to a live session, a strong method and the last day of proof", async () => {
  const h = await setupRouteHarness();
  try {
    const userId = await h.signIn("listed");
    const env = { OPERATOR_EMAILS: "listed@example.com" };
    const now = new Date();
    const id = (await loginManagementSession(h.request("/", { as: "listed" })))!;
    const read = () => readSessionEvidence(h.db, userId, id, now);
    const change = (values: Partial<typeof session.$inferInsert>) => h.db.update(session).set(values).where(eq(session.id, id));
    for (const method of ["passkey", "google", "email_link", "email_code", null]) {
      for (const age of [0, DAY_MS, DAY_MS + 1, -1, null]) {
        await change({ reauthenticationMethod: method, reauthenticatedAt: age === null ? null : new Date(now.getTime() - age) });
        expect(hasOperatorAccess(userId, await read(), env, now)).toBe((method === "passkey" || method === "google") && (age === 0 || age === DAY_MS));
      }
    }
    await change({ reauthenticationMethod: "passkey", reauthenticatedAt: now });
    expect(await readSessionEvidence(h.db, "other", id, now)).toBeNull();
    expect(await readSessionEvidence(h.db, userId, undefined, now)).toBeNull();
    await change({ expiresAt: now });
    expect(await read()).toBeNull();
    await change({ expiresAt: new Date(+now + DAY_MS), createdAt: new Date(+now - RETENTION.sessionAbsoluteDays * DAY_MS) });
    expect(await read()).toBeNull();
  } finally { h.restore(); }
});

it("keeps simultaneous email and passkey sessions separate, including moderator assignments", async () => {
  const h = await setupRouteHarness();
  try {
    vi.stubEnv("OPERATOR_EMAILS", "listed@example.com");
    vi.stubEnv("ENABLED_LANGS", "ja,en");
    const id = await h.signIn("listed", { passkey: true });
    await h.signIn("mail", { email: "listed@example.com", profile: false });
    const request = (as: string) => h.request("/", { as });
    expect((await getMemberScope(request("listed"))).operator).toBe(true);
    expect(await getMemberScope(request("mail"))).toEqual({ operator: false, langs: [] });
    await grantModerator(h.db, id, id, "ja");
    const mail = request("mail");
    const [scope, viewer] = await Promise.all([getMemberScope(mail), getRequestViewer(mail)]);
    expect(scope).toEqual({ operator: false, langs: ["ja"] });
    expect(inScope(viewer.scope, "ja")).toBe(true);
    expect(inScope(viewer.scope, "en")).toBe(false);
  } finally { h.restore(); }
});
