import fs from "node:fs";
import path from "node:path";
import { createDraft } from "../app/lib/drafts.server";
import { setFollow } from "../app/lib/follows.server";
import { NOTIFICATIONS_PER_PAGE } from "../app/lib/notifications.server";
import { and, eq } from "drizzle-orm";
import type { Db } from "../app/lib/db/client.server";
import { drafts, notifications, profiles, pushDeliveries, pushSubscriptions, villages } from "../app/lib/db/schema";
import { villagesEnabled } from "../app/lib/villages-enabled.server";
import { changeVillageMembership } from "../app/lib/villages.server";
import { createReply, createTopic } from "../app/lib/entries.server";
export async function seedFrame(db: Db, dir: string) {
  const id = async (handle: string) => (await db.select({ id: profiles.userId }).from(profiles).where(eq(profiles.handle, handle)))[0].id;
  if (villagesEnabled()) {
    await changeVillageMembership(db, await id("frame_nojs"), "en", "join");
    await changeVillageMembership(db, await id("frame_no_villages"), "ja", "leave");
    const [ended] = await db.insert(villages).values({ slug: "frame-ended-default", kind: "open", endedAt: new Date() }).returning();
    await db.update(profiles).set({ defaultVillageId: ended.id }).where(eq(profiles.userId, await id("frame_ended_default")));
    await db.update(profiles).set({ defaultVillageId: null }).where(eq(profiles.userId, await id("frame_empty_default")));
  }
  const now = new Date("2020-01-01T00:00:00Z");
  const readerId = await id("frame_notice_reader");
  const topic = await createTopic(db, readerId, { title: "A notification owned by the frame reader", body: "Notification opening", lang: "ja" }, { now });
  if (!topic.ok) throw new Error("Frame notification topic failed");
  const reply = await createReply(db, await id("frame_notice_writer"), topic.id, { body: "A reply for the frame reader", lang: "ja" }, { now });
  if (!reply.ok) throw new Error("Frame notification reply failed");
  // Keep the posts off fresh-topic lists and the unread notification within its retention window.
  await db.update(notifications).set({ createdAt: new Date() })
    .where(and(eq(notifications.entryId, reply.id), eq(notifications.userId, readerId)));
  const notice = { actorId: await id("frame_notice_writer"), entryId: reply.id, threadId: topic.id };
  const later = await id("notice_later_page");
  await setFollow(db, later, topic.id, true);
  await db.insert(notifications).values([
    { ...notice, userId: later, kind: "followed_thread" },
    ...Array.from({ length: NOTIFICATIONS_PER_PAGE }, () => ({ ...notice, userId: later, kind: "mention", readAt: new Date() })),
  ]);
  const quiet = await id("notice_quiet");
  await setFollow(db, quiet, topic.id, true);
  if (!villagesEnabled()) await db.insert(notifications).values({ userId: quiet, kind: "village_added" });
  if (process.env.WEB_PUSH === "1") {
    const userId = await id("notice_subset");
    const [read] = await db.insert(notifications).values([
      { ...notice, userId, kind: "mention", readAt: new Date() },
      { ...notice, userId, kind: "reply_to_topic" },
    ]).returning();
    const expiresAt = new Date(Date.now() + 86_400_000);
    const subscriptionId = "notice-subset";
    await db.insert(pushSubscriptions).values({
      id: subscriptionId, userId, browserSecretHash: "fixture", vapidPublicKey: "fixture", browser: "Chrome", os: "Linux",
      authorizingSessionId: "fixture", authorizedUntil: expiresAt,
    });
    const [delivery] = await db.insert(pushDeliveries).values({
      userId, subscriptionId, generation: 1, notificationId: read.id, notificationIds: [read.id], completedAt: new Date(), expiresAt,
    }).returning();
    fs.writeFileSync(path.join(dir, "notice-subset"), String(delivery.id));
  }
  for (const lang of ["en", "ja"] as const) {
    const userId = await id(`frame_with_long_member_name_${lang}`);
    await db.insert(notifications).values(Array.from({ length: 100 }, () => ({ ...notice, userId, kind: "mention" })));
    const draft = await createDraft(db, userId, { kind: "topic", body: "Draft badge fixture", lang }, { via: "api" });
    if (!draft.ok) throw new Error(draft.error);
    await db.update(drafts).set({ previewedAt: new Date() }).where(eq(drafts.id, draft.id));
  }
  const passkey = await createTopic(db, await id("frame_passkey"), { title: "Passkey prompt scope", body: "An independently owned reading screen", lang: "ja" }, { now });
  if (!passkey.ok) throw new Error("Frame passkey topic failed");
}
