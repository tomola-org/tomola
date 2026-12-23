import { createTopic, getThread } from "~/lib/entries.server";
import { loader as history } from "~/routes/entry-history";
import { loader as image } from "~/routes/media-file";
import { loader as stances } from "~/routes/stances-md";
import { loader as reports } from "~/routes/mod";
import { loader as navigation } from "~/routes/member-layout";
import { loader as login, action as submit } from "~/routes/login";
import { expectOperatorPageReauthentication } from "./helpers/reauth";
import { eq } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";
import { hasOperatorAccess, readSessionEvidence } from "~/lib/auth/login-reauthentication.server";
import { getMemberScope, getRequestViewer, loginManagementSession } from "~/lib/auth/session.server";
import { entries, media, session } from "~/lib/db/schema";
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

it("protects hidden posts, history, images, Markdown and the report queue across two sessions", async () => {
  const h = await setupRouteHarness();
  try {
    const author = await h.signIn("author");
    const userId = await h.signIn("listed", { passkey: true });
    await h.signIn("mail", { email: "listed@example.com", profile: false });
    vi.stubEnv("OPERATOR_EMAILS", "listed@example.com");
    const id = "b".repeat(64), path = `/media/${id}-1x1.webp`;
    await h.db.insert(media).values({ id, uploadedBy: author, bytes: Buffer.from([1]), byteSize: 1, mime: "image/webp", width: 1, height: 1 });
    const topic = await createTopic(h.db, author, { title: "Hidden question", lang: "ja", body: `![example](${path})`, asksStance: true });
    if (!topic.ok) throw new Error(topic.error);
    await h.db.update(entries).set({ hiddenAt: new Date() }).where(eq(entries.id, topic.id));
    await h.db.update(session).set({ createdAt: new Date(Date.now() - 2 * DAY_MS) }).where(eq(session.userId, userId));
    for (const as of ["mail", "listed"]) {
      const verified = as === "listed";
      const req = (url: string) => h.request(url, { as });
      const args = (url: string) => h.args(req(url), { id: String(topic.id), version: "current" });
      const viewer = await getRequestViewer(req("/"));
      const thread = await getThread(h.db, topic.id, { viewer });
      expect(thread?.topic.visibility).toBe(verified ? "hidden" : "hidden-redacted");
      const status = verified ? 200 : 404;
      expect((await h.outcome(() => history(args(`/t/${topic.id}/history/current`)))).status).toBe(status);
      expect((await image({ request: req(path) })).status).toBe(status);
      expect((await stances(args(`/t/${topic.id}/stances.md`))).status).toBe(status);
      const queue = await h.outcome(() => reports(args("/mod")));
      if (verified) expect(queue.status).toBe(200);
      else expectOperatorPageReauthentication(queue, "/mod");
    }
  } finally { h.restore(); }
});

it("offers verification to listed members with no methods and refuses email submissions", async () => {
  const h = await setupRouteHarness();
  try {
    const as = "listed";
    await h.signIn(as);
    vi.stubEnv("OPERATOR_EMAILS", "listed@example.com");
    expect(await navigation({ request: h.request("/", { as }) })).toMatchObject({ isOperator: false, canVerifyOperator: true });
    const url = "/login?reauth=operator&next=%2Fadmin%2Froles";
    const page = await login(h.args(h.request(url, { as })));
    expect(page).toMatchObject({ codePending: null, cancelTo: "/", verifying: { strongOnly: true, hasPasskey: false } });
    expect(page).not.toHaveProperty("google");
    for (const intent of ["", "login-code", "login-resend"]) {
      const form = { intent, email: "listed@example.com", code: "123456", reauth: "1" };
      expect((await h.outcome(() => submit(h.args(h.request(url, { as, form }))))).status).toBe(404);
    }
  } finally { h.restore(); }
});
