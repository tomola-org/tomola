import { createHash } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { drafts, entries, entryMedia, media, notifications, villages, votes } from "~/lib/db/schema";
import { createDraft, getDraft, listDrafts } from "~/lib/drafts.server";
import { createReply } from "~/lib/entries.server";
import { loadChanges } from "~/lib/md/changes.server";
import { listAlternativeRefs, listObjectionRefs, listObjections, loadAltOrigin } from "~/lib/objections.server";
import { immediateNotification } from "~/lib/notification-access.server";
import { listNotifications } from "~/lib/notifications.server";
import { loadReactions, NO_REACTIONS, setVote } from "~/lib/votes.server";
import { loader as mediaFile } from "~/routes/media-file";
import { loader as objectionPage } from "~/routes/topic-objections";
import { setupRouteHarness, type RouteHarness } from "./helpers/route-harness";

let h: RouteHarness, author: string, reader: string;
const langs = { readLangs: ["en"], displayLang: "en" } as const;
const draftText = { lang: "en", body: "My draft text." };
const unavailable = { ok: false, error: "thread_not_found" };

beforeAll(async () => {
  h = await setupRouteHarness();
  author = await h.signIn("place_writer", { readLangs: ["en"] });
  reader = await h.signIn("place_reader", { readLangs: ["en"] });
});
afterAll(() => h.restore());

it.each([
  { kind: "closed", slug: "quiet-grove", readable: false },
  { kind: "open", slug: null, readable: false },
  { kind: "open", slug: "shared-grove", readable: true },
  { kind: null, slug: null, readable: true },
])("applies the place rules for $kind with slug $slug", async ({ kind, slug, readable }) => {
  const [place] = kind === null ? [] : await h.db.insert(villages).values({ kind, slug, name: "Grove" }).returning({ id: villages.id });
  const [question, untitled] = await h.db.insert(entries).values([
    { kind: "topic", authorId: author, lang: "en", title: "Paths through the grove", body: "Which path should we take?", villageId: place?.id, asksStance: true },
    { kind: "topic", authorId: author, lang: "en", body: "A walk by the river.", villageId: place?.id },
  ]).returning({ id: entries.id });
  const [reply, alternative] = await h.db.insert(entries).values([
    { kind: "reply", threadId: question.id, authorId: author, lang: "en", body: "Consider access in winter.", stanceTag: "objection" },
    { kind: "topic", authorId: author, lang: "en", title: "Winter paths", body: "Which paths stay open?", altOf: question.id, asksStance: true },
  ]).returning({ id: entries.id });
  const image = createHash("sha256").update(`grove-${question.id}`).digest("hex");
  await h.db.insert(media).values({ id: image, uploadedBy: author, bytes: Buffer.from([1]), byteSize: 1, mime: "image/webp", width: 1, height: 1 });
  await h.db.insert(entryMedia).values({ entryId: reply.id, mediaId: image, isOwnerReference: true });
  const [replyDraft, altDraft] = await h.db.insert(drafts).values([
    { ...draftText, kind: "reply", authorId: reader, threadId: untitled.id },
    { ...draftText, kind: "topic", authorId: reader, title: "My alternative", asksStance: true, altOf: question.id },
  ]).returning({ id: drafts.id });

  const { changes } = await loadChanges(h.db, { since: null });
  for (const entry of [question, untitled, reply]) expect(changes.some(change => change.id === entry.id)).toBe(readable);
  for (const as of ["place_reader", "place_writer"]) {
    expect((await mediaFile({ request: h.request(`/media/${image}-1x1.webp`, { as }) })).status).toBe(readable ? 200 : 404);
  }
  if (!readable) {
    await h.db.insert(entryMedia).values({ entryId: alternative.id, mediaId: image, isOwnerReference: true });
    expect((await mediaFile({ request: h.request(`/media/${image}-1x1.webp`, { as: "place_reader" }) })).status).toBe(200);
  }

  const posted = await createReply(h.db, reader, question.id, draftText);
  expect(posted).toMatchObject(readable ? { ok: true } : unavailable);
  for (const id of [question.id, reply.id]) {
    expect(await setVote(h.db, reader, id, true)).toEqual(readable
      ? { ok: true, voted: true, changed: true }
      : { ok: false, error: "not_found" });
    if (!readable) await h.db.insert(votes).values({ entryId: id, voterId: reader, voterArea: "en" });
    expect((await loadReactions(h.db, [{ id }], reader)).get(id)).toEqual(readable
      ? { insightful: { total: 1, langs: 1 }, mine: true } : NO_REACTIONS);
    expect(await setVote(h.db, reader, id, false)).toEqual({ ok: true, voted: false, changed: true });
  }
  const loadPage = () => objectionPage(h.args(h.request(`/t/${question.id}/objections`, { as: "place_reader" }), { id: String(question.id) }));
  expect((await h.outcome(loadPage)).status).toBe(readable ? 200 : 404);
  const panel = await listObjections(h.db, question.id, { ...langs, page: 1 });
  expect(panel.objections.map(row => row.id)).toEqual(readable ? [reply.id] : []);
  expect(panel.alternatives.map(row => row.id)).toEqual(readable ? [alternative.id] : []);
  expect((await listObjectionRefs(h.db, question.id)).map(row => row.id)).toEqual(readable ? [reply.id] : []);
  expect((await listAlternativeRefs(h.db, question.id)).map(row => row.id)).toEqual(readable ? [alternative.id] : []);
  expect((await loadAltOrigin(h.db, question.id, langs))?.id ?? null).toBe(readable ? question.id : null);

  const [notice] = await h.db.insert(notifications).values({
    userId: reader, kind: "mention", threadId: question.id, entryId: reply.id, actorId: author,
  }).returning({ id: notifications.id });
  const { items } = await listNotifications(h.db, reader, { id: notice.id, excerpts: true });
  expect(items[0]).toMatchObject({
    unavailable: !readable, topicTitle: readable ? "Paths through the grove" : null,
    excerpt: readable ? "Consider access in winter." : null,
  });
  expect((await immediateNotification(h.db, reader, notice.id)) !== null).toBe(readable);

  expect(await createDraft(h.db, reader, { ...draftText, kind: "reply", threadId: question.id }))
    .toMatchObject(readable ? { ok: true } : unavailable);
  expect(await createDraft(h.db, reader, { ...draftText, kind: "topic" }, { responseTo: question.id }))
    .toMatchObject(readable ? { ok: true } : unavailable);
  expect(await createDraft(h.db, reader, { ...draftText, kind: "topic", title: "Another path", asksStance: true, altOf: question.id }))
    .toMatchObject(readable ? { ok: true } : { ok: false, error: "invalid_alt_of" });
  const threadTitle = readable ? "A walk by the river." : null;
  expect(await getDraft(h.db, reader, replyDraft.id)).toMatchObject({ threadTitle, body: draftText.body });
  expect(await getDraft(h.db, reader, altDraft.id)).toMatchObject({ body: draftText.body, altTitle: readable ? "Paths through the grove" : null });
  expect((await listDrafts(h.db, reader)).find(row => row.id === replyDraft.id)).toMatchObject({ threadTitle, excerpt: draftText.body });
  if (!readable) expect((await h.db.select().from(drafts).where(eq(drafts.id, replyDraft.id)))[0].threadId).toBe(untitled.id);
});
