import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createAppeal, getAppealableAction, listModerationRecords } from "~/lib/appeals.server";
import { moderationActions, notifications } from "~/lib/db/schema";
import { createReply, createTopic } from "~/lib/entries.server";
import { createReport, hideEntry, suspendMember } from "~/lib/moderation.server";
import { READING_BATCH } from "~/lib/reading-page";
import { daysBefore, RETENTION } from "~/lib/retention";
import { runRetentionCleanup } from "~/lib/retention.server";
import Records, { loader } from "~/routes/settings-moderation";
import { renderInRouter } from "./helpers/render-in-router";
import { routeElement } from "./helpers/route-fixtures";
import { setupRouteHarness, type RouteHarness } from "./helpers/route-harness";

let h: RouteHarness;
const path = "/settings/moderation";
const load = (as?: string, query = "") => loader(h.args(h.request(path + query, { as })));

beforeAll(async () => {
  h = await setupRouteHarness();
  for (const name of ["subject", "reporter", "record_mod", "many"]) await h.signIn(name);
});
afterAll(() => h.restore());

it("keeps actions and appeal links accessible to their suspended subject after both notification cutoffs", async () => {
  const { db, ids } = h;
  const actor = { id: ids.record_mod, scope: { operator: true, langs: [] } };
  const topic = await createTopic(db, ids.subject, { lang: "en", body: "Public topic" });
  if (!topic.ok) throw new Error(topic.error);
  const reply = await createReply(db, ids.subject, topic.id, { lang: "en", body: "Private reply evidence" });
  if (!reply.ok) throw new Error(reply.error);
  await createReport(db, ids.reporter, { entryId: reply.id, reason: "other", note: "Private report" });
  const hidden = await hideEntry(db, actor, { entryId: reply.id, reason: "spam", note: "Repeated advertising" });
  const suspended = await suspendMember(db, actor, { userId: ids.subject, reason: "spam", note: "Repeated activity", days: 5 });
  if (!hidden.ok || !suspended.ok) throw new Error("Expected both actions");
  const now = new Date();
  const old = daysBefore(now, RETENTION.unreadNotificationDays + 1);
  const read = daysBefore(now, RETENTION.readNotificationDays + 1);
  await db.update(notifications).set({ createdAt: old }).where(eq(notifications.actionId, hidden.actionId));
  await db.update(notifications).set({ createdAt: read, readAt: read }).where(eq(notifications.actionId, suspended.actionId));
  const notices = () => db.select().from(notifications).where(eq(notifications.userId, ids.subject));
  const notes = await import("~/routes/notifications");
  const loadNotes = () => notes.loader(h.args(h.request("/notifications", { as: "subject" })));
  const before = await notices();
  expect(before).toHaveLength(2);
  const beforeData = await loadNotes();
  const noticeHtml = await renderInRouter(() => routeElement(notes.default, { loaderData: beforeData }), "/notifications");
  for (const notice of before) expect(noticeHtml).toContain(`href="/notifications/${notice.id}/open?target=appeal"`);
  await runRetentionCleanup(db, now);
  expect(await notices()).toEqual([]);

  expect(await h.outcome(() => load())).toMatchObject({ status: 302 });
  for (const other of ["reporter", "record_mod"]) expect((await load(other)).items).toEqual([]);
  const page = await load("subject");
  expect(page.items).toMatchObject([
    { actionId: suspended.actionId, action: "suspend", status: null },
    { actionId: hidden.actionId, action: "hide", reason: "spam", note: "Repeated advertising", status: null },
  ]);
  const html = await renderInRouter(() => routeElement(Records, { loaderData: page }), path);
  for (const id of [hidden.actionId, suspended.actionId]) expect(html).toContain(`href="/appeal/${id}"`);
  for (const secret of [ids.reporter, ids.record_mod, "Private reply evidence", "Private report"]) {
    expect(JSON.stringify(page)).not.toContain(secret);
    expect(html).not.toContain(secret);
  }
  expect(await createAppeal(db, ids.subject, hidden.actionId, "Review this action")).toMatchObject({ ok: true });
  expect((await load("subject")).items[1].status).toBe("open");
  const settings = await import("~/routes/settings");
  const settingsData = await settings.loader(h.args(h.request("/settings", { as: "subject" })));
  const notesData = await loadNotes();
  expect(await renderInRouter(() => routeElement(settings.default, { loaderData: settingsData }), "/settings")).toContain(`href="${path}"`);
  expect(await renderInRouter(() => routeElement(notes.default, { loaderData: notesData }), "/notifications")).toContain(`href="${path}"`);
});

it("pages through tied dates in both directions and keeps the same scope as individual appeals", async () => {
  const { db, ids } = h;
  const common = { targetUserId: ids.many, actorId: ids.record_mod, reason: "other", createdAt: new Date("2026-10-10") };
  const rows = await db.insert(moderationActions).values(Array.from({ length: READING_BATCH + 3 }, (_, i) =>
    ({ ...common, action: ["clear_avatar", "clear_display_name", "exclude_reactions"][i % 3] }))).returning();
  const [excluded] = await db.insert(moderationActions).values({ ...common, action: "include_reactions" }).returning();
  const [oldest] = await db.insert(moderationActions).values({ ...common, createdAt: new Date("2026-10-01"), action: "clear_avatar" }).returning();
  const first = await load("many");
  expect(first.previous).toBeNull();
  expect(first.next).toBeTruthy();
  const firstHtml = await renderInRouter(() => routeElement(Records, { loaderData: first }), path);
  expect(firstHtml).toContain(`href="${path}?after=${first.next}"`);
  const second = await load("many", `?after=${first.next}`);
  expect(second.next).toBeNull();
  expect(second.previous).toBeTruthy();
  expect(await load("many", `?before=${second.previous}`)).toEqual(first);
  const all = [...first.items, ...second.items];
  expect(all.map(item => item.actionId)).toEqual([...rows.map(row => row.id).sort((a, b) => b - a), oldest.id]);
  expect(await getAppealableAction(db, ids.many, excluded.id)).toBeNull();
  for (const item of all.slice(0, 3)) expect(await getAppealableAction(db, ids.many, item.actionId)).toMatchObject({ action: item.action });
  expect((await listModerationRecords(db, ids.reporter, { after: first.next! })).items).toEqual([]);
  expect((await h.outcome(() => load("many", "?after=invalid"))).status).toBe(400);
});
