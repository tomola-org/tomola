import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createAvatarReport } from "~/lib/avatar-moderation.server";
import { reauthenticationCancelPath } from "~/lib/auth/credential-session.server";
import {
  entries, entryRevisions, media, moderationActions, profiles, reports, session, villageAiMaterialReports,
  villageAiMaterials, villageAiMaterialVersions, villageEvents, villages,
} from "~/lib/db/schema";
import { createDisplayNameReport } from "~/lib/display-name-moderation.server";
import { displayNamesVersion } from "~/lib/display-names.server";
import { createTopic } from "~/lib/entries.server";
import { DAY_MS } from "~/lib/retention";
import { grantModerator } from "~/lib/roles.server";
import { createVillageReport, villageModerationVersion } from "~/lib/village-moderation.server";
import { ensureLanguageVillages } from "~/lib/villages.server";
import { action as moderate } from "~/routes/mod";
import { loader as editForm, action as edit } from "~/routes/topic-edit";
import { action as villageAction } from "~/routes/village";
import { action as materialAction } from "~/routes/village-nushi";
import { expectModerationReauthentication, expectOperatorPageReauthentication, withStaleSession } from "./helpers/reauth";
import { setupRouteHarness, type RouteHarness } from "./helpers/route-harness";
import { setCurrentStance } from "./helpers/stances";

let h: RouteHarness;
const listed = "listed", dual = "dual", author = "author", ordinary = "ordinary";
beforeAll(async () => {
  vi.stubEnv("ENABLED_LANGS", "ja,en");
  vi.stubEnv("VILLAGES", "1");
  h = await setupRouteHarness();
  await ensureLanguageVillages(h.db);
  for (const handle of [listed, dual, author, ordinary]) await h.signIn(handle, { passkey: handle === listed || handle === dual });
  vi.stubEnv("OPERATOR_EMAILS", "listed@example.com,dual@example.com");
  await grantModerator(h.db, h.ids[listed], h.ids[dual], "ja");
  // Only the operator proof has expired. The moderator login is still current.
  await h.db.update(session).set({ reauthenticatedAt: new Date(Date.now() - DAY_MS - 1000) })
    .where(inArray(session.userId, [h.ids[listed], h.ids[dual]]));
});
afterAll(() => { h.restore(); vi.unstubAllEnvs(); });

it.each(["hide", "unhide", "dismiss"])("verifies before %s of village AI material and preserves assigned moderation", async intent => {
  const slug = `material-${intent}`, path = `/v/${slug}/nushi`;
  const [village] = await h.db.insert(villages).values({ slug, kind: "open", name: "Reading group" }).returning();
  const villageId = village.id;
  const [original] = await h.db.insert(villageAiMaterials).values({ villageId, body: "Notes", lang: "ja", hiddenAt: intent === "unhide" ? new Date() : null }).returning();
  const [report] = await h.db.insert(villageAiMaterialReports).values({ villageId, version: 1, reporterId: h.ids[author], reason: "spam" }).returning();
  const send = (as: string) => h.outcome(() => materialAction(h.args(h.request(path, { as, form: { intent: `material-${intent}`, version: "1", note: "Review" } }), { slug })));
  const material = () => h.db.select().from(villageAiMaterials).where(eq(villageAiMaterials.villageId, villageId));
  const flags = () => h.db.select().from(villageAiMaterialReports).where(eq(villageAiMaterialReports.villageId, villageId));
  expectModerationReauthentication(await send(listed), path, "operator");
  expect((await send(ordinary)).status).toBe(403);
  expect(await material()).toEqual([original]);
  expect(await flags()).toEqual([report]);
  expect(await h.db.select().from(villageAiMaterialVersions).where(eq(villageAiMaterialVersions.villageId, villageId))).toEqual([]);
  expect((await send(dual)).status).toBe(200);
  if (intent === "dismiss") expect(await flags()).toMatchObject([{ status: "dismissed", handledBy: h.ids[dual] }]);
  else expect(await material()).toMatchObject([{ version: 2, operatorHidden: false, hiddenAt: intent === "hide" ? expect.any(Date) : null }]);
});

it("asks for operator verification before reversing an operator hide in an assigned language", async () => {
  const slug = "operator-hidden", path = `/v/${slug}/nushi`;
  const [village] = await h.db.insert(villages).values({ slug, kind: "open", name: "Reading group" }).returning();
  const [original] = await h.db.insert(villageAiMaterials).values({
    villageId: village.id, body: "Notes", lang: "ja", hiddenAt: new Date(), operatorHidden: true,
  }).returning();
  const form = { intent: "material-unhide", version: "1", note: "Reviewed" };
  await withStaleSession(h, dual, async () => {
    const result = await h.outcome(() => materialAction(h.args(h.request(path, { as: dual, form }), { slug })));
    expectModerationReauthentication(result, path, "operator");
  });
  expect(await h.db.select().from(villageAiMaterials).where(eq(villageAiMaterials.villageId, village.id))).toEqual([original]);
});

it("verifies locked question corrections on both routes without preventing assigned fixes", async () => {
  const topic = await createTopic(h.db, h.ids[author], { title: "Original question", body: "Question body", lang: "ja", asksStance: true });
  if (!topic.ok) throw new Error(topic.error);
  const id = topic.id, path = `/t/${id}/edit`;
  expect(await setCurrentStance(h.db, h.ids[ordinary], { questionId: id, position: "agree", expectedVersion: 0 })).toMatchObject({ ok: true });
  const row = () => h.db.select().from(entries).where(eq(entries.id, id));
  const [before] = await row();
  const form = { title: "Corrected question", body: before.body, note: "Typo", sourceHash: before.sourceHash! };
  const load = (as: string) => h.outcome(() => editForm(h.args(h.request(path, { as }), { id: String(id) })));
  const send = (as: string) => h.outcome(() => edit(h.args(h.request(path, { as, form }), { id: String(id) })));
  expectOperatorPageReauthentication(await load(listed), path);
  expect(reauthenticationCancelPath(path, "operator")).toBe(`/t/${id}`);
  expectModerationReauthentication(await send(listed), path, "operator");
  expect((await load(ordinary)).status).toBe(403);
  expect((await send(ordinary)).status).toBe(403);
  expect(await row()).toEqual([before]);
  expect(await h.db.select().from(entryRevisions).where(eq(entryRevisions.entryId, id))).toEqual([]);
  expect(await h.db.select().from(moderationActions).where(eq(moderationActions.targetEntryId, id))).toEqual([]);
  expect(await load(dual)).toMatchObject({ status: 200, value: { fix: true } });
  expect(await send(dual)).toMatchObject({ status: 302, location: `/t/${id}` });
  expect(await row()).toMatchObject([{ title: form.title }]);
});

it("allows an unverified operator to edit their own topic", async () => {
  const topic = await createTopic(h.db, h.ids[listed], { title: "Original title", body: "Original body", lang: "ja" });
  if (!topic.ok) throw new Error(topic.error);
  const path = `/t/${topic.id}/edit`, params = { id: String(topic.id) };
  const page = await editForm(h.args(h.request(path, { as: listed }), params));
  const form = { title: "Updated title", body: page.entry.body, editVersion: page.editVersion };
  expect((await h.outcome(() => edit(h.args(h.request(path, { as: listed, form }), params)))).status).toBe(302);
  expect(await h.db.select().from(entries).where(eq(entries.id, topic.id))).toMatchObject([{ title: form.title }]);
});

it("preserves the member's 403 and verifies a listed editor of a language village before saving", async () => {
  const path = "/v/en", slug = "en";
  const row = () => h.db.select().from(villages).where(eq(villages.slug, slug));
  const [before] = await row();
  const events = () => h.db.select().from(villageEvents).where(eq(villageEvents.villageId, before.id));
  const originalEvents = await events();
  const send = (as: string) => h.outcome(() => villageAction(h.args(h.request(path, { as, form: { intent: "edit", description: "New description" } }), { slug })));
  expectModerationReauthentication(await send(listed), path, "operator");
  expect((await send(ordinary)).status).toBe(403);
  expect(await row()).toEqual([before]);
  expect(await events()).toEqual(originalEvents);
});

it("uses moderator authority for assigned posts and requests operator verification outside that scope", async () => {
  for (const lang of ["en", "ja"] as const) {
    const topic = await createTopic(h.db, h.ids[author], { title: `Reported topic ${lang}`, body: "Reported body", lang });
    if (!topic.ok) throw new Error(topic.error);
    const form = { intent: "hide", entryId: String(topic.id), reason: "spam", note: "Review" };
    const result = await h.outcome(() => moderate({ request: h.request("/mod", { as: dual, form }) }));
    const actions = await h.db.select().from(moderationActions).where(eq(moderationActions.targetEntryId, topic.id));
    if (lang === "ja") {
      expect(result).toMatchObject({ status: 302, location: "/mod" });
      expect(actions).toMatchObject([{ action: "hide", actedAsOperator: false }]);
    } else {
      expectModerationReauthentication(result, "/mod", "operator");
      expect(actions).toEqual([]);
      expect(await h.db.select().from(entries).where(eq(entries.id, topic.id))).toMatchObject([{ hiddenAt: null }]);
    }
  }
});

it("keeps operator-only moderation pending for an assigned moderator without proof", async () => {
  const userId = h.ids[author], reporterId = h.ids[ordinary], mediaId = "a".repeat(64);
  const [image] = await h.db.insert(media).values({ id: mediaId, uploadedBy: userId, bytes: Buffer.from([1]), byteSize: 1, mime: "image/webp", width: 1, height: 1 }).returning();
  const [person] = await h.db.update(profiles).set({ avatarMediaId: mediaId, displayName: "Reported name" }).where(eq(profiles.userId, userId)).returning();
  const [village] = await h.db.insert(villages).values({ slug: "reported-group", kind: "open", name: "Reported group", iconMediaId: mediaId }).returning();
  const avatar = await createAvatarReport(h.db, reporterId, userId, { reason: "spam" });
  const name = await createDisplayNameReport(h.db, reporterId, userId, { reason: "spam" });
  const group = await createVillageReport(h.db, reporterId, { slug: village.slug!, reason: "spam" });
  if (!avatar.ok || !name.ok || !group.ok) throw new Error("Report setup failed");
  const villageVersion = await villageModerationVersion(h.db, village.id);
  const returnTo = "/mod?tab=open#review";
  const verify = async (intent: string, fields: Record<string, string>) => {
    const form = { intent, reason: "spam", note: "Review", confirm: "1", returnTo, ...fields };
    const result = await h.outcome(() => moderate({ request: h.request("/mod", { as: dual, form }) }));
    expectModerationReauthentication(result, returnTo, "operator");
  };
  const actions = () => h.db.select().from(moderationActions).where(eq(moderationActions.actorId, h.ids[dual]));
  const before = await actions();
  await verify("delete-media", { mediaId });
  await withStaleSession(h, dual, async () => {
    await verify("delete-media", { mediaId });
    const form = { intent: "hide", entryId: "1", returnTo };
    expectModerationReauthentication(await h.outcome(() => moderate({ request: h.request("/mod", { as: dual, form }) })), returnTo);
  });
  for (const intent of ["clear-avatar", "dismiss-avatar"]) await verify(intent, { userId, reportId: String(avatar.id), avatarVersion: mediaId });
  for (const intent of ["clear-display-name", "dismiss-display-name"]) await verify(intent, { userId, reportId: String(name.id), displayNamesVersion: displayNamesVersion(person) });
  for (const intent of ["village-fix", "village-end", "village-dismiss", "village-clear-icon", "village-clear-voice"]) {
    await verify(intent, { reportId: String(group.id), villageVersion, name: "Corrected group" });
  }
  expect(await actions()).toEqual(before);
  expect(await h.db.select().from(media).where(eq(media.id, mediaId))).toEqual([image]);
  expect(await h.db.select().from(profiles).where(eq(profiles.userId, userId))).toEqual([person]);
  expect(await h.db.select().from(villages).where(eq(villages.id, village.id))).toEqual([village]);
  const pending = await h.db.select().from(reports).where(inArray(reports.id, [avatar.id, name.id, group.id]));
  expect(pending.map(row => row.status)).toEqual(["open", "open", "open"]);
});
