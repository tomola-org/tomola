

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { createAuth } from "~/lib/auth/auth.server";
import { invitations, user } from "~/lib/db/schema";
import {
  createInvitation,
  findValidInvitationByToken,
  invitationSenderHandle,
  hashInvitationToken,
  listInvitations,
  markInvitationUsed,
  normalizeEmail,
  pruneInvitationRecipients,
  revokeInvitation,
} from "~/lib/invitations.server";
import { createProfile } from "~/lib/profiles.server";
import { m } from "~/paraglide/messages.js";
import { createTestDb } from "./helpers/db";
import { setupRouteHarness, type RouteHarness } from "./helpers/route-harness";
import { renderInRouter } from "./helpers/render-in-router";
import { routeElement } from "./helpers/route-fixtures";

describe("invitations", () => {
  it("tells the invitation page who sent it, and nothing when there is no sender or no profile", async () => {
    const db = await createTestDb();
    await db.insert(user).values([{ id: "sender", name: "Sender", email: "sender@example.com" }, { id: "bare", name: "Bare", email: "bare@example.com" }]);
    await createProfile(db, "sender", { handle: "aiko", homeArea: "ja" });
    const fromMember = await createInvitation(db, { email: "a@example.com", createdBy: "sender" });
    const fromCli = await createInvitation(db, { email: "b@example.com" });
    const fromBare = await createInvitation(db, { email: "c@example.com", createdBy: "bare" });
    expect(await invitationSenderHandle(db, (await findValidInvitationByToken(db, fromMember.token))!)).toBe("aiko");
    expect(await invitationSenderHandle(db, (await findValidInvitationByToken(db, fromCli.token))!)).toBeNull();
    expect(await invitationSenderHandle(db, (await findValidInvitationByToken(db, fromBare.token))!)).toBeNull();
  });
  it("only lets the issuer or an operator revoke, and never consumes a revoked invitation", async () => {
    const db = await createTestDb();
    await db.insert(user).values([{ id: "issuer", name: "Issuer", email: "issuer@example.com" }, { id: "stranger", name: "Stranger", email: "stranger@example.com" }]);
    const invite = await createInvitation(db, { email: "revoked@example.com", createdBy: "issuer" });
    const [row] = await listInvitations(db, { createdBy: "issuer" });
    expect(await revokeInvitation(db, "stranger", row.id)).toBe(false);
    expect(await findValidInvitationByToken(db, invite.token)).not.toBeNull();
    expect(await revokeInvitation(db, "issuer", row.id)).toBe(true);
    expect(await findValidInvitationByToken(db, invite.token)).toBeNull();
    expect(await markInvitationUsed(db, invite.email)).toBe(0);
    expect((await listInvitations(db, { createdBy: "issuer" }))[0].status).toBe("revoked");
    await createInvitation(db, { email: "operator-revoke@example.com" });
    const other = (await listInvitations(db)).find(r => r.email === "operator-revoke@example.com")!;
    expect(await revokeInvitation(db, "stranger", other.id, { operator: true })).toBe(true);
  });
  it("clears unused recipients thirty days after expiry and used recipients thirty days after use", async () => {
    const db = await createTestDb();
    const now = new Date("2030-01-01T00:00:00Z");
    const ago = (days: number) => new Date(now.getTime() - days * 86_400_000);
    const expired = await createInvitation(db, { email: "expired@example.com", deliveryLocale: "ja", now: ago(31), ttlDays: 1 });
    const recentlyExpired = await createInvitation(db, { email: "recently-expired@example.com", now: ago(30), ttlDays: 1 });
    const used = await createInvitation(db, { email: "used@example.com", now: ago(31) });
    const recentlyUsed = await createInvitation(db, { email: "recently-used@example.com", now: ago(31), ttlDays: 3 });
    const valid = await createInvitation(db, { email: "valid@example.com", now: ago(1) });
    expect(await markInvitationUsed(db, used.email, { now: ago(30) })).toBe(1);
    expect(await markInvitationUsed(db, recentlyUsed.email, { now: ago(29) })).toBe(1);

    await pruneInvitationRecipients(db, now);
    const rows = new Map((await db.select().from(invitations)).map(row => [row.id, row]));
    expect(rows.get(expired.id)).toMatchObject({ email: null, deliveryStatus: null, deliveryLocale: null, usedAt: null });
    expect(rows.get(used.id)).toMatchObject({ email: null, usedAt: ago(30) });
    for (const kept of [recentlyExpired, recentlyUsed, valid]) expect(rows.get(kept.id)?.email).toBe(kept.email);
  });
  it("normalizes email", () => {
    expect(normalizeEmail("  Alice@Example.COM ")).toBe("alice@example.com");
  });

  it("creates an invitation that can be found by token", async () => {
    const db = await createTestDb();
    const inv = await createInvitation(db, { email: "Alice@example.com" });
    expect(inv.token).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    expect(inv.email).toBe("alice@example.com");
    expect((await findValidInvitationByToken(db, inv.token))?.email).toBe("alice@example.com");
  });

  it("does not return expired invitations", async () => {
    const db = await createTestDb();
    const now = new Date("2026-10-01T00:00:00Z");
    const inv = await createInvitation(db, { email: "b@example.com", ttlDays: 1, now });
    const later = new Date("2026-10-03T00:00:00Z");
    expect(await findValidInvitationByToken(db, inv.token, later)).toBeNull();
  });

  it("does not return used invitations", async () => {
    const db = await createTestDb();
    const inv = await createInvitation(db, { email: "c@example.com" });
    expect(await markInvitationUsed(db, "c@example.com")).toBe(1);
    expect(await findValidInvitationByToken(db, inv.token)).toBeNull();
  });

  it("returns null for unknown tokens", async () => {
    const db = await createTestDb();
    expect(await findValidInvitationByToken(db, "nope")).toBeNull();
  });
});

describe("invitation tokens are stored as hashes", () => {
  it("keeps only the SHA-256 of the token; the plaintext is returned once and is nowhere in the table", async () => {
    const db = await createTestDb();
    const inv = await createInvitation(db, { email: "hash@example.com" });
    const [row] = await db.select().from(invitations).where(eq(invitations.email, "hash@example.com"));
    expect(row.tokenHash).toBe(hashInvitationToken(inv.token));
    expect(row.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    // Matches SQL sha256 too; the migration uses the same expression.
    const res = (await db.execute(sql`select encode(sha256(convert_to(${inv.token}, 'UTF8')), 'hex') as h`)) as unknown as { rows: Array<{ h: string }> };
    expect(res.rows[0].h).toBe(row.tokenHash);
    expect(JSON.stringify(row)).not.toContain(inv.token);
    // Supplying the stored hash as a token cannot find the invitation.
    expect(await findValidInvitationByToken(db, row.tokenHash)).toBeNull();
    expect((await findValidInvitationByToken(db, inv.token))?.id).toBe(row.id);
  });
});

describe("markInvitationUsed", () => {
  it("uses exactly one valid invitation and says how many it used", async () => {
    const db = await createTestDb();
    await createInvitation(db, { email: "x@example.com" });
    await createInvitation(db, { email: "x@example.com" });
    expect(await markInvitationUsed(db, "X@example.com", { usedBy: "u1" })).toBe(1);
    expect(await markInvitationUsed(db, "x@example.com", { usedBy: "u2" })).toBe(1);
    expect(await markInvitationUsed(db, "x@example.com", { usedBy: "u3" })).toBe(0);
    const rows = await db.select().from(invitations).orderBy(invitations.usedBy);
    expect(rows.map((r) => r.usedBy)).toEqual(["u1", "u2"]);
    expect(rows.every((r) => r.usedAt !== null)).toBe(true);
  });

  it("does not use expired or already used invitations, or another address's", async () => {
    const db = await createTestDb();
    await createInvitation(db, { email: "old@example.com", now: new Date("2020-01-01T00:00:00Z"), ttlDays: 1 });
    await createInvitation(db, { email: "other@example.com" });
    expect(await markInvitationUsed(db, "old@example.com")).toBe(0);
    expect(await markInvitationUsed(db, "nobody@example.com")).toBe(0);
    expect((await db.select().from(invitations).where(eq(invitations.email, "other@example.com")))[0].usedAt).toBeNull();
  });

  it("lets only one of several concurrent callers use a single invitation", async () => {
    const db = await createTestDb();
    await createInvitation(db, { email: "race@example.com" });
    const counts = await Promise.all(Array.from({ length: 8 }, (_, i) => markInvitationUsed(db, "race@example.com", { usedBy: `u${i}` })));
    expect(counts.filter((n) => n === 1)).toHaveLength(1);
    expect(counts.filter((n) => n === 0)).toHaveLength(7);
    const [row] = await db.select().from(invitations);
    expect(row.usedBy).toMatch(/^u[0-7]$/);
  });
});

describe("signing up with an invitation", () => {
  const SECRET = "test-secret-0123456789abcdef0123456789abcdef";
  async function setup() {
    const db = await createTestDb();
    const sent: { email: string; token: string }[] = [];
    const auth = createAuth(db, {
      baseURL: "http://localhost:5173",
      secret: SECRET,
      sendMagicLink: async ({ email, token }) => {
        sent.push({ email, token });
      },
    });
    const link = async (email: string) => {
      await auth.api.signInMagicLink({ body: { email }, headers: new Headers() });
      return sent.at(-1)!.token;
    };
    const verify = (token: string) => auth.api.magicLinkVerify({ query: { token }, headers: new Headers(), asResponse: true });
    return { db, auth, link, verify };
  }

  it("records which user the invitation created, and uses the invitation", async () => {
    const { db, link, verify } = await setup();
    await createInvitation(db, { email: "alice@example.com" });
    expect((await verify(await link("alice@example.com"))).status).toBe(200);
    const [u] = await db.select().from(user).where(eq(user.email, "alice@example.com"));
    const [inv] = await db.select().from(invitations);
    expect(inv.usedBy).toBe(u.id);
    expect(inv.usedAt).not.toBeNull();
  });

  it("creates exactly one user when two links for the same address are verified at the same time, with one invitation", async () => {
    const { db, link, verify } = await setup();
    await createInvitation(db, { email: "race@example.com" });
    const tokens = [await link("race@example.com"), await link("race@example.com")];
    await Promise.allSettled(tokens.map((t) => verify(t)));
    expect(await db.select().from(user).where(eq(user.email, "race@example.com"))).toHaveLength(1);
    const [inv] = await db.select().from(invitations);
    expect(inv.usedBy).not.toBeNull();
  });

  it("creates nobody when the invitation was used up by someone else in between", async () => {
    const { db, link, verify } = await setup();
    await createInvitation(db, { email: "late@example.com" });
    const token = await link("late@example.com");
    expect(await markInvitationUsed(db, "late@example.com")).toBe(1);
    const res = await verify(token);
    expect(res.status).not.toBe(200);
    expect(await db.select().from(user).where(eq(user.email, "late@example.com"))).toHaveLength(0);
  });
});

describe("the operator's invitation list", () => {
  let h: RouteHarness;
  const saved = process.env.OPERATOR_EMAILS;
  beforeAll(async () => {
    h = await setupRouteHarness();
    await h.signIn("hana", { passkey: true, homeArea: "ja" });
    await h.signIn("somchai", { homeArea: "th", readLangs: ["th"] });
  });
  afterAll(() => {
    h.restore();
    if (saved === undefined) delete process.env.OPERATOR_EMAILS;
    else process.env.OPERATOR_EMAILS = saved;
  });

  it("keeps the invitation token out of Referer and the invitation page out of storage and search", async () => {
    expect((await import("~/routes/invite")).headers()).toEqual({ "Cache-Control": "no-store", "Referrer-Policy": "strict-origin", "X-Robots-Tag": "noindex" });
  });

  it("allows same-origin referrers on private documents and suppresses them on data and redirects", async () => {
    const url = "https://forum.example.com/";
    const document = new Request(url);
    const form = new Request(url, { method: "POST", headers: { "Sec-Fetch-Dest": "document" } });
    const fetch = new Request(url, { method: "POST", headers: { "Sec-Fetch-Dest": "empty" } });
    for (const route of [await import("~/routes/admin-invitations"), await import("~/routes/invites-new"),
      await import("~/routes/invites-bulk"), await import("~/routes/invites-shared"), await import("~/routes/auth-recover-passkeys")]) {
      const headers = route.headers();
      const html = () => new Response("<html></html>", { headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } });
      for (const [request, response, policy] of [
        [document, html(), "same-origin"],
        [form, html(), "same-origin"],
        [fetch, html(), "no-referrer"],
        [fetch, Response.json({}, { headers }), "no-referrer"],
        [form, new Response(null, { status: 303, headers: { ...headers, Location: "/invites/shared" } }), "no-referrer"],
      ] as const) {
        const result = await route.middleware[0]({ request } as never, async () => response);
        expect(result.headers.get("Referrer-Policy")).toBe(policy);
        expect(result.headers.get("Cache-Control")).toBe("no-store");
        expect(result.headers.get("X-Robots-Tag")).toBe("noindex");
      }
    }
  });

  it("the link a member creates is built from BETTER_AUTH_URL, never from the request's own address", async () => {
    const saved = process.env.BETTER_AUTH_URL;
    try {
      process.env.BETTER_AUTH_URL = "https://forum.example.org/";
      const { action } = await import("~/routes/invites-new");
      const request = new Request("http://evil.example/invites/new", {
        method: "POST",
        headers: { origin: "https://forum.example.org", cookie: h.request("/", { as: "hana" }).headers.get("cookie")! },
        body: new URLSearchParams({ email: "someone@example.com" }),
      });
      const res = (await action(h.args(request))) as { url: string };
      expect(res.url).toMatch(/^https:\/\/forum\.example\.org\/invite\/[A-Za-z0-9_-]{43}\?openExternalBrowser=1$/);
    } finally {
      if (saved === undefined) delete process.env.BETTER_AUTH_URL;
      else process.env.BETTER_AUTH_URL = saved;
    }
  });

  it("refuses the member's own normalized address without creating an invitation", async () => {
    const { action } = await import("~/routes/invites-new");
    const before = await h.db.select().from(invitations);
    for (const email of ["hana@example.com", " HANA@EXAMPLE.COM "]) {
      expect(await action(h.args(h.request("/invites/new", { as: "hana", form: { email } })))).toEqual({ url: null, error: "self_invitation" });
    }
    expect(await h.db.select().from(invitations)).toEqual(before);
  });

  it("does not disclose whether another invitee is already a member", async () => {
    const { action } = await import("~/routes/invites-new");
    for (const email of ["somchai@example.com", "unknown-invitee@example.com"]) {
      expect(await action(h.args(h.request("/invites/new", { as: "hana", form: { email } })))).toEqual({ url: expect.stringMatching(/\/invite\/[A-Za-z0-9_-]{43}\?openExternalBrowser=1$/), error: null });
    }
  });

  it("is for operators only: visitors go to the login, other members get 404", async () => {
    const { loader } = await import("~/routes/admin-invitations");
    process.env.OPERATOR_EMAILS = "hana@example.com";
    expect(await h.outcome(async () => (await loader(h.args(h.request("/admin/invitations")))))).toMatchObject({ status: 302, location: "/login?next=%2Fadmin%2Finvitations" });
    expect(await h.outcome(async () => (await loader(h.args(h.request("/admin/invitations", { as: "somchai" })))))).toMatchObject({ status: 404 });
    process.env.OPERATOR_EMAILS = "";
    expect(await h.outcome(async () => (await loader(h.args(h.request("/admin/invitations", { as: "hana" })))))).toMatchObject({ status: 404 });
  });

  it("limits a member's invitation history to cancellation information, without linking invitees to accounts", async () => {
    const { loader } = await import("~/routes/invites-new");
    await createInvitation(h.db, { email: "private-invitee@example.com", createdBy: h.ids.hana });
    await markInvitationUsed(h.db, "private-invitee@example.com", { usedBy: h.ids.somchai });
    const result = await loader(h.args(h.request("/invites/new", { as: "hana" })));
    const row = result.invitations.find(invitation => invitation.email === "private-invitee@example.com")!;
    expect(row).toMatchObject({ id: expect.any(String), email: "private-invitee@example.com", status: "used" });
    expect(row).not.toHaveProperty("usedByHandle");
    expect(row).not.toHaveProperty("usedByExists");
    expect(JSON.stringify(row)).not.toContain("somchai");
  });

  it("lists who invited whom, the dates, and who used each invitation — never the links", async () => {
    const { loader } = await import("~/routes/admin-invitations");
    process.env.OPERATOR_EMAILS = "hana@example.com";
    const hana = h.ids.hana;
    const valid = await createInvitation(h.db, { email: "new@example.com", createdBy: hana, now: new Date(Date.now() + 1000) });
    await createInvitation(h.db, { email: "cli@example.com", now: new Date("2020-01-01T00:00:00Z"), ttlDays: 1 });
    const res = await h.outcome(async () => (await loader(h.args(h.request("/admin/invitations", { as: "hana" })))));
    expect(res.status).toBe(200);
    const rows = (res.value as { rows: Awaited<ReturnType<typeof listInvitations>> }).rows;
    const byEmail = Object.fromEntries(rows.map((r) => [r.email, r]));
    expect(byEmail["new@example.com"]).toMatchObject({ inviterHandle: "hana", status: "valid", usedAt: null, usedByHandle: null });
    expect(byEmail["cli@example.com"]).toMatchObject({ inviterHandle: null, status: "expired" });
    // The invitation consumed by signIn() has used_by pointing to that user and includes the handle.
    expect(byEmail["somchai@example.com"]).toMatchObject({ status: "used", usedByHandle: "somchai", usedByExists: true });
    expect(byEmail["hana@example.com"]).toMatchObject({ status: "used", usedByHandle: "hana" });
    // Newest first.
    expect(rows[0].email).toBe("new@example.com");
    expect(JSON.stringify(res.value)).not.toContain(valid.token);
  });

  it("renders an erased recipient in the operator list without exposing the invitee account to the inviter", async () => {
    const { default: AdminInvitations, loader } = await import("~/routes/admin-invitations");
    const { loader: memberLoader } = await import("~/routes/invites-new");
    process.env.OPERATOR_EMAILS = "hana@example.com";
    const usedAt = new Date(Date.now() - 31 * 86_400_000);
    const invitation = await createInvitation(h.db, { email: "erased-invitee@example.com", createdBy: h.ids.somchai, now: usedAt });
    expect(await markInvitationUsed(h.db, invitation.email, { usedBy: h.ids.hana, now: usedAt })).toBe(1);
    await pruneInvitationRecipients(h.db);

    const loaderData = await loader(h.args(h.request("/admin/invitations", { as: "hana" })));
    expect(loaderData.rows.find(row => row.id === invitation.id)).toMatchObject({
      email: null, status: "used", inviterHandle: "somchai", usedByHandle: "hana", usedByExists: true, usedAt,
    });
    const html = await renderInRouter(() => routeElement(AdminInvitations, { loaderData }), "/admin/invitations");
    expect(html).toContain(m.invites_recipient_removed());
    expect(html).not.toContain(invitation.email);
    const history = await memberLoader(h.args(h.request("/invites/new", { as: "somchai" })));
    const memberRow = history.invitations.find(row => row.id === invitation.id);
    expect(memberRow).toMatchObject({ email: null, status: "used" });
    expect(memberRow).not.toHaveProperty("usedByHandle");
    expect(memberRow).not.toHaveProperty("usedByExists");
  });

  it("tells apart a user with no display name yet and an invitation used without any account", async () => {
    const { db } = h;
    await createInvitation(db, { email: "noprofile@example.com" });
    await createInvitation(db, { email: "ghost@example.com" });
    await db.insert(user).values({ id: "np", name: "", email: "noprofile@example.com", emailVerified: true });
    expect(await markInvitationUsed(db, "noprofile@example.com", { usedBy: "np" })).toBe(1);
    expect(await markInvitationUsed(db, "ghost@example.com", { usedBy: "missing-user" })).toBe(1);
    const rows = await listInvitations(db);
    const byEmail = Object.fromEntries(rows.map((r) => [r.email, r]));
    expect(byEmail["noprofile@example.com"]).toMatchObject({ status: "used", usedByHandle: null, usedByExists: true });
    expect(byEmail["ghost@example.com"]).toMatchObject({ status: "used", usedByHandle: null, usedByExists: false });
    await createProfile(db, "np", { handle: "np", homeArea: "ja", readLangs: ["ja"] });
    expect((await listInvitations(db)).find((r) => r.email === "noprofile@example.com")?.usedByHandle).toBe("np");
  });
});
