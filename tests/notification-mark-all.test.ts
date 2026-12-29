import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { notifications, pushDeliveries } from "~/lib/db/schema";
import { createReply, createTopic } from "~/lib/entries.server";
import { setFollow } from "~/lib/follows.server";
import * as notices from "~/lib/notifications.server";
import { registerPush } from "~/lib/push/subscriptions.server";
import Notifications, { action, loader } from "~/routes/notifications";
import { configurePush, identity, pushAuthorization, subscription } from "./helpers/push";
import { renderInRouter } from "./helpers/render-in-router";
import { routeElement } from "./helpers/route-fixtures";
import { setupRouteHarness, type RouteHarness } from "./helpers/route-harness";

let h: RouteHarness;
let topic: number, reply: number;
beforeAll(async () => {
  h = await setupRouteHarness();
  const author = await h.signIn("author");
  const post = await createTopic(h.db, author, { lang: "en", title: "A topic", body: "Followed post" });
  if (!post.ok) throw new Error(post.error);
  topic = post.id;
  const response = await createReply(h.db, author, topic, { lang: "en", body: "Followed reply" });
  if (!response.ok) throw new Error(response.error);
  reply = response.id;
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
afterAll(() => h.restore());

async function screen(as: string, suffix = "") {
  const path = `/notifications${suffix}`;
  const data = await loader(h.args(h.request(path, { as })));
  const html = await renderInRouter(() => routeElement(Notifications, { loaderData: data }), path);
  expect(html.includes('name="intent" value="read-all"')).toBe(data.hasUnread);
  return data;
}
async function mark(as: string, suffix = "") {
  const request = h.request(`/notifications${suffix}`, { as, form: { intent: "read-all", page: "1" } });
  expect(await h.outcome(() => action(h.args(request)))).toMatchObject({ status: 302, location: "/notifications" });
}

it.each(["mention", "followed_thread"])("offers mark-all on a read first page for a later %s", async kind => {
  const userId = await h.signIn(kind);
  const notice = { userId, kind, actorId: h.ids.author, threadId: topic, entryId: reply };
  await h.db.insert(notifications).values([
    notice, ...Array.from({ length: notices.NOTIFICATIONS_PER_PAGE }, () => ({ ...notice, kind: "mention", readAt: new Date() })),
  ]);
  const first = await screen(kind);
  expect(first.hasNext).toBe(true);
  expect(first.items.every(item => item.read)).toBe(true);
  expect(first.hasUnread).toBe(true);
  expect((await screen(kind, "?page=2")).items).toMatchObject([{ kind, read: false }]);
  await mark(kind);
  expect(await screen(kind, "?page=2")).toMatchObject({ hasUnread: false, items: [{ read: true }] });
});

it("does not offer mark-all for disabled features, other recipients or followed activity without unread rows", async () => {
  const userId = await h.signIn("quiet");
  await setFollow(h.db, userId, topic, true);
  await h.db.insert(notifications).values([{ userId: h.ids.author, kind: "mention" }, { userId, kind: "village_added" }]);
  vi.stubEnv("VILLAGES", "");
  expect(await screen("quiet")).toMatchObject({ hasUnread: false, items: [] });
  vi.stubEnv("VILLAGES", "1");
  expect(await screen("quiet")).toMatchObject({ hasUnread: true, items: [{ kind: "village_added" }] });
  await mark("quiet");
  // Exercise the distinction even if the followed activity indicator changes independently.
  vi.spyOn(notices, "hasUnreadFollowedThread").mockResolvedValue(true);
  expect(await screen("quiet")).toMatchObject({ unreadTotal: 1, hasUnread: false });
});

it("keeps bulk marking global on a read push subset and drops the delivery on redirect", async () => {
  configurePush();
  const userId = await h.signIn("subset");
  const browser = identity();
  await registerPush(h.db, userId, browser, subscription(), "Chrome/1 Linux", await pushAuthorization(h.db, userId));
  const notice = { userId, kind: "mention", actorId: h.ids.author, entryId: reply, threadId: topic };
  const [read] = await h.db.insert(notifications).values([{ ...notice, readAt: new Date() }, notice]).returning();
  const [delivery] = await h.db.insert(pushDeliveries).values({
    userId, subscriptionId: browser.id, generation: 1, notificationId: read.id, notificationIds: [read.id], expiresAt: new Date(Date.now() + 60_000),
  }).returning();
  const suffix = `?push=${delivery.id}`;
  expect(await screen("subset", suffix)).toMatchObject({ hasUnread: true, items: [{ id: read.id, read: true }] });
  await mark("subset", suffix);
  expect(await notices.hasUnreadListNotifications(h.db, userId)).toBe(false);
  expect(await h.db.select().from(notifications).where(eq(notifications.userId, userId))).toHaveLength(2);
});
