import type { DisplayNames } from "./display-names.server";
import { avatarAppealUrl } from "./avatar-moderation.server";
import { finishChatVisibility, lockChatReportTarget, prepareChatReversal, type ChatVisibilityChange } from "./village-chat-reports.server";
import { signalVillageChat } from "./village-chat-events.server";
import { and, asc, desc, eq, getTableColumns, gt, inArray, isNotNull, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { withMarkdownRestore } from "./markdown-budget.server";
import { isPrunedRevision } from "./retention";
import type { Db, Tx } from "~/lib/db/client.server";
import { appeals, entries, entryRevisions, moderationActions, profiles, reports, chatReportSnapshots, villageMembers, villageEvents, villages, type SavedMentionBinding } from "~/lib/db/schema";
import { applyEntryEdit, hasNul, recomputeThreadActivity, renderEntryHtml } from "~/lib/entries.server";
import { isSourceLang, type SourceLang } from "~/lib/languages";
import { cursorTime } from "./reading-page.server";
import { decodeReadingCursor, encodeReadingCursor, READING_BATCH } from "./reading-page";
import { APPEALABLE_ACTIONS, MEMBER_ACTIONS, isAppealable, isReason, type AppealStatus, type ModerationAction, type ReportReason } from "~/lib/moderation";
import { readMentionBindings, resolveSourceMentions } from "~/lib/mentions.server";
import { latestEntryAction, lockEntry, lockMember } from "~/lib/moderation.server";
import { canReadReviewData, isolatedReviewCopies, reviewContents } from "~/lib/revision-protection.server";
import { historyPath, revisionCounts } from "~/lib/entry-history.server";
import { createAppealNotification } from "~/lib/notifications.server";
import { getModScope, inLanguageScope, inScope, isModerator, type ModScope } from "~/lib/roles.server";
import { enqueueRestoredEmbeddings } from "~/lib/embeddings.server";
import { touchAltOriginal } from "~/lib/questions.server";
import { lockReferenceTopics, touchReferenceTopics } from "~/lib/related-discussions.server";
import { enqueueTranslations, previousBodyTranslationLangs, replaceSegments } from "~/lib/translations.server";

import { readSessionEvidence } from "~/lib/auth/login-reauthentication.server";
import { lockVillageSlugClaims } from "~/lib/village-slugs.server";
import { isVillageOwner, lockVillageActor, lockModeratedVillage, reverseVillageAction, villageAppealMetadata, type VillageMetadata } from "~/lib/village-moderation.server";

// Appeals.
// - The subject of an action (hide, delete, suspend, exclude_reactions, fix_entry) may appeal once per action: the entry author, suspended member, member whose stances and 「なるほど」 are excluded from counts, or author of an edited pinned question.
//   Suspended members may still appeal.
// - A moderator for any language or an operator reviews the appeal. The person who took the action cannot review it, nor can the appellant review their own appeal.
//   Decide upheld or overturned. Overturning automatically reverses the action (unhide, unsuspend, restore deleted entries, and requeue translations)
//   and records a new opposing action (unhide, unsuspend, restore). Reverse only if the original action's effect still persists.
//   Notify the appellant of the result (appeal_decided).

export const MAX_APPEAL_TEXT = 2000;
export const MAX_DECISION_NOTE = 1000;

// reversed: whether overturning actually reversed the action (false if its effect had already ended).
export type AppealSummary = { id: number; status: AppealStatus; text: string; decisionNote: string | null; createdAt: Date; decidedAt: Date | null; reversed: boolean | null };
export type AppealableAction = {
  avatarUrl?: string | null;
  displayNames?: DisplayNames | null;
  automatic?: boolean;
  chat?: { body: string | null; lang: string; createdAt: string; pruned: boolean };
  village?: VillageMetadata | null;
  villageBefore?: VillageMetadata | null;
  actionId: number;
  action: (typeof APPEALABLE_ACTIONS)[number];
  reason: ReportReason;
  // Explanation of the action, shown to its subject.
  note: string;
  createdAt: Date;
  // Suspension deadline, for suspensions.
  until: Date | null;
  // Hidden or deleted entries belonging to the subject; show their content to that member.
  entry: { id: number; threadId: number; kind: "topic" | "reply"; lang: SourceLang; title: string | null; body: string } | null;
  // For fix_entry, the title and body immediately before the edit (entry_revisions at the action's revision_id). entry holds the current title and body. Null for other actions.
  before: PreFixText | null;
  beforeDeleted: boolean;
  appeal: AppealSummary | null;
  villageAppealOwn?: boolean;
};

// Title and body as they were just before a fix_entry action.
export type PreFixText = { title: string | null; body: string };

// A suspension may come from a chat report, but the suspended member
// remains its subject even after the reported text has expired.
const affectedMember = sql<string | null>`case
  when ${inArray(moderationActions.action, MEMBER_ACTIONS)} then ${moderationActions.targetUserId}
  when ${moderationActions.targetChatMessageId} is not null then ${chatReportSnapshots.authorId}
  else ${entries.authorId} end`;

async function loadAction(db: Db, actionId: number) {
  const chatId = sql<string | null>`coalesce(${moderationActions.targetChatMessageId},
    case when ${moderationActions.action} = 'suspend' then ${reports.chatMessageId} end)`;
  const [row] = await db
    .select({ ...getTableColumns(moderationActions), affectedUserId: affectedMember, chatMessageId: chatId, chatLang: chatReportSnapshots.lang })
    .from(moderationActions)
    .leftJoin(entries, eq(entries.id, moderationActions.targetEntryId))
    .leftJoin(reports, eq(reports.id, moderationActions.reportId))
    .leftJoin(chatReportSnapshots, eq(chatReportSnapshots.messageId, chatId))
    .where(eq(moderationActions.id, actionId));
  if (!row || !isAppealable(row.action) || (!row.affectedUserId && !row.targetVillageId)) return null;
  return { ...row, action: row.action };
}

type LoadedAction = NonNullable<Awaited<ReturnType<typeof loadAction>>>;

// Both the member's list and the appeal page use this scope. Village appeals
// are shared by current owners and remain available to the original appellant.
// An individual post or member appeal needs no village lookup.
function memberActions(db: Db, userId: string, options: { action?: LoadedAction; boundary?: SQL }) {
  const village = isNotNull(moderationActions.targetVillageId);
  const ownership = options.action?.targetVillageId === null ? undefined : and(village, or(
    eq(appeals.appellantId, userId),
    sql`exists (select 1 from ${villageMembers} where ${villageMembers.villageId} = ${moderationActions.targetVillageId}
      and ${villageMembers.userId} = ${userId} and ${villageMembers.role} = 'owner')`,
  ));
  return db.select({
    actionId: moderationActions.id, action: moderationActions.action, createdAt: moderationActions.createdAt,
    stamp: cursorTime(moderationActions.createdAt), until: moderationActions.until, reason: moderationActions.reason,
    note: sql<string>`case when ${moderationActions.automatic} then '' else ${moderationActions.note} end`,
    appealId: appeals.id, status: appeals.status, reversed: appeals.reversed,
  }).from(moderationActions)
    .leftJoin(entries, eq(entries.id, moderationActions.targetEntryId))
    .leftJoin(chatReportSnapshots, eq(chatReportSnapshots.messageId, moderationActions.targetChatMessageId))
    .leftJoin(appeals, and(eq(appeals.actionId, moderationActions.id), or(village, eq(appeals.appellantId, userId))))
    .where(and(inArray(moderationActions.action, APPEALABLE_ACTIONS),
      or(and(isNull(moderationActions.targetVillageId), eq(affectedMember, userId)), ownership),
      options.action && eq(moderationActions.id, options.action.id), options.boundary));
}

export async function listModerationRecords(db: Db, userId: string, options: { before?: string; after?: string } = {}) {
  const newer = options.before !== undefined;
  const raw = options.before ?? options.after;
  const keys = raw === undefined ? null : decodeReadingCursor(raw, "moderation").keys;
  const boundary = keys ? sql`(${moderationActions.createdAt}, ${moderationActions.id}) ${newer ? sql`>` : sql`<`} (${keys[0]}, ${keys[1]})` : undefined;
  const order = newer ? asc : desc;
  const rows = await memberActions(db, userId, { boundary })
    .orderBy(order(moderationActions.createdAt), order(moderationActions.id)).limit(READING_BATCH + 1);
  const visible = rows.slice(0, READING_BATCH);
  if (newer) visible.reverse();
  const cursor = (row: typeof rows[number]) => encodeReadingCursor({ order: "moderation", keys: [row.stamp, row.actionId] });
  const more = rows.length > READING_BATCH;
  return {
    previous: visible.length && (newer ? more : keys) ? cursor(visible[0]) : null,
    next: visible.length && (newer ? keys : more) ? cursor(visible.at(-1)!) : null,
    items: visible.map(row => ({
      actionId: row.actionId, action: row.action as AppealableAction["action"],
      date: row.createdAt.toISOString().slice(0, 10), until: row.until?.toISOString().slice(0, 16).replace("T", " ") ?? null,
      reason: isReason(row.reason) ? row.reason : "other" as const, note: row.note,
      status: row.status as AppealStatus | null, reversed: row.reversed,
    })),
  };
}

// The appellant sees only the same surviving source as other history readers.
// Distinguish an author's deletion from an irreversible retention purge.
async function loadPreFixText(db: Db, action: LoadedAction) {
  if (action.action !== "fix_entry" || action.revisionId === null || action.targetEntryId === null) return null;
  const [revision] = await db
    .select({ title: entryRevisions.title, body: entryRevisions.body, deletedAt: entryRevisions.deletedAt })
    .from(entryRevisions)
    .where(and(eq(entryRevisions.id, action.revisionId), eq(entryRevisions.entryId, action.targetEntryId)));
  return revision;
}

// Use only for the existing review queue and reversal, after checking authority.
function reviewText(copy: SQL) {
  return {
    title: sql<string | null>`coalesce(${copy}->>'title', ${entryRevisions.title})`,
    body: sql<string>`coalesce(${copy}->>'body', ${entryRevisions.body})`,
  };
}

// Whether this member may appeal the action. Return null for anyone other than its subject, without revealing another person's action.
export async function getAppealableAction(db: Db, userId: string, actionId: number): Promise<AppealableAction | null> {
  const action = await loadAction(db, actionId);
  if (!action) return null;
  const [record] = await memberActions(db, userId, { action }).limit(1);
  if (!record) return null;
  const [appeal] = record.appealId === null ? [] : await db.select().from(appeals).where(eq(appeals.id, record.appealId));
  const previous = await loadPreFixText(db, action);
  let entry: AppealableAction["entry"] = null;
  if (action.targetEntryId !== null) {
    const [e] = await db
      .select({ id: entries.id, threadId: entries.threadId, kind: entries.kind, lang: entries.lang, title: entries.title, body: entries.body })
      .from(entries)
      .where(eq(entries.id, action.targetEntryId));
    if (e && isSourceLang(e.lang)) entry = { id: e.id, threadId: e.threadId ?? e.id, kind: e.kind as "topic" | "reply", lang: e.lang, title: e.title, body: e.body };
  }
  const [chat] = action.chatMessageId ? await db.select({ body: chatReportSnapshots.body, lang: chatReportSnapshots.lang, createdAt: chatReportSnapshots.messageCreatedAt, prunedAt: chatReportSnapshots.prunedAt }).from(chatReportSnapshots).where(and(eq(chatReportSnapshots.messageId, action.chatMessageId), eq(chatReportSnapshots.authorId, userId))) : [];
  return {
    ...(chat ? { chat: { body: chat.body, lang: chat.lang, createdAt: chat.createdAt.toISOString(), pruned: chat.prunedAt !== null } } : {}),
    ...(action.targetVillageId !== null ? { ...await villageAppealMetadata(db, action.targetVillageId, action.villageEventId), villageAppealOwn: appeal ? appeal.appellantId === userId : true } : {}),
    ...(action.action === "clear_village_icon" ? { avatarUrl: await avatarAppealUrl(db, action.iconMediaIdBefore) } : {}),
    ...(action.action === "clear_avatar" ? { avatarUrl: await avatarAppealUrl(db, action.avatarMediaIdBefore) } : {}),
    ...(action.action === "clear_display_name" ? { displayNames: action.displayNamesBefore } : {}),
    actionId,
    ...(action.automatic ? { automatic: true } : {}),
    action: action.action,
    reason: isReason(action.reason) ? action.reason : "other",
    note: action.note,
    createdAt: action.createdAt,
    until: action.until,
    entry,
    before: previous && !previous.deletedAt && !isPrunedRevision(previous) ? { title: previous.title, body: previous.body } : null,
    beforeDeleted: !!previous?.deletedAt,
    appeal: appeal
      ? { id: appeal.id, status: appeal.status as AppealStatus, text: appeal.text, decisionNote: appeal.decisionNote, createdAt: appeal.createdAt, decidedAt: appeal.decidedAt, reversed: appeal.reversed }
      : null,
  };
}

export type AppealError = "not_found" | "invalid_text" | "duplicate";

// File an appeal. Only the subject may do so (not_found for others), once per action (duplicate). An explanation is required, up to 2,000 characters.
export async function createAppeal(db: Db, userId: string, actionId: number, text: unknown, opts: { now?: Date } = {}): Promise<{ ok: true; id: number } | { ok: false; error: AppealError }> {
  const action = await loadAction(db, actionId);
  if (!action || action.targetVillageId === null && action.affectedUserId !== userId) return { ok: false, error: "not_found" };
  const body = typeof text === "string" ? text.trim() : "";
  if (body === "" || [...body].length > MAX_APPEAL_TEXT || hasNul(body)) return { ok: false, error: "invalid_text" };
  if (action.targetVillageId !== null) {
    const villageId = action.targetVillageId;
    return db.transaction(async tx => {
      await lockVillageActor(tx, userId);
      const village = await lockModeratedVillage(tx, villageId);
      if (!village || !await isVillageOwner(tx, villageId, userId)) return { ok: false as const, error: "not_found" as const };
      await tx.select({ id: moderationActions.id }).from(moderationActions).where(eq(moderationActions.id, action.id)).for("update");
      const [existing] = await tx.select({ id: appeals.id }).from(appeals).where(eq(appeals.actionId, action.id)).limit(1);
      if (existing) return { ok: false as const, error: "duplicate" as const };
      const [row] = await tx.insert(appeals).values({ actionId, appellantId: userId, text: body, createdAt: opts.now }).returning({ id: appeals.id });
      return { ok: true as const, id: row.id };
    });
  }
  if (action.chatMessageId) {
    return db.transaction(async tx => {
      await lockChatReportTarget(tx, action.chatMessageId!);
      const fresh = await loadAction(tx, actionId);
      if (!fresh || fresh.affectedUserId !== userId) return { ok: false as const, error: "not_found" as const };
      const [row] = await tx.insert(appeals).values({ actionId, appellantId: userId, text: body, createdAt: opts.now }).onConflictDoNothing({ target: [appeals.actionId, appeals.appellantId] }).returning({ id: appeals.id });
      return row ? { ok: true as const, id: row.id } : { ok: false as const, error: "duplicate" as const };
    });
  }
  return db.transaction(async tx => {
    let entryId = action.targetEntryId;
    let identityUserId = action.action === "clear_avatar" || action.action === "clear_display_name" ? action.targetUserId : null;
    if (entryId === null && action.reportId !== null) {
      const [report] = await tx.select({ entryId: reports.entryId, avatarUserId: reports.avatarUserId, displayNameUserId: reports.displayNameUserId }).from(reports).where(eq(reports.id, action.reportId));
      entryId = report?.entryId ?? null;
      identityUserId ??= report?.avatarUserId ?? report?.displayNameUserId ?? null;
    }
    // Identity evidence pruning uses the same profile lock. A committed appeal
    // protects its copies; filing after pruning remains possible without them.
    if (identityUserId !== null) await tx.select({ id: profiles.userId }).from(profiles).where(eq(profiles.userId, identityUserId)).for("update");
    // Serialize filing with retention. An appeal committed first protects its text;
    // an appeal filed after pruning remains possible, with no text to restore.
    if (entryId !== null) await tx.select({ id: entries.id }).from(entries).where(eq(entries.id, entryId)).for("no key update");
    const [row] = await tx.insert(appeals).values({ actionId, appellantId: userId, text: body, createdAt: opts.now })
      .onConflictDoNothing({ target: [appeals.actionId, appeals.appellantId] }).returning({ id: appeals.id });
    return row ? { ok: true as const, id: row.id } : { ok: false as const, error: "duplicate" as const };
  });
}

// ---- Review screen (/mod/appeals) ----

export type AppealCard = {
  avatarUrl?: string | null;
  displayNames?: DisplayNames | null;
  chat?: { lang: string };
  village?: VillageMetadata | null;
  villageBefore?: VillageMetadata | null;
  id: number;
  createdAt: Date;
  text: string;
  appellantHandle: string;
  action: (typeof APPEALABLE_ACTIONS)[number];
  reason: ReportReason;
  note: string;
  actionDate: Date;
  until: Date | null;
  // The affected entry (hide/delete), with its content shown for review. For suspensions, the reported entry, if any.
  entry: { id: number; threadId: number; kind: "topic" | "reply"; lang: SourceLang; title: string | null; body: string; hidden: boolean; deleted: boolean; history: string | null } | null;
  // For fix_entry, the title and body immediately before the edit (entry holds the current values). Null for other actions.
  before: PreFixText | null;
};

type Reviewer = { id: string; scope: ModScope; sessionId?: string };

// Recheck authority after acquiring the appeal lock. Never let a stale page
// grant previously assigned languages or upgrade a moderator to operator.
async function currentReviewer(db: Db, reviewer: Reviewer, purpose: "queue" | "reverse") {
  if (!isolatedReviewCopies()) return true;
  const { id, scope, sessionId } = reviewer;
  const login = await readSessionEvidence(db, id, sessionId);
  if (!login) return false;
  const actual = await getModScope(db, { id, email: login.email }, login);
  if (scope.operator ? !actual.operator : !scope.langs.every(lang => actual.langs.includes(lang))) return false;
  return canReadReviewData(db, id, scope.operator, sessionId, purpose);
}

// Pending appeals, oldest first. Return only to authorized reviewers (moderators/operators), omitting appeals where they took the action or are the appellant.
// Do not expose the name of the person who took the action.
export async function listOpenAppeals(db: Db, reviewer: Reviewer, opts: { page?: number; limit?: number } = {}): Promise<{ cards: AppealCard[]; page: number; hasNext: boolean }> {
  const page = opts.page ?? 1;
  const limit = opts.limit ?? 20;
  if (!isModerator(reviewer.scope) || !await currentReviewer(db, reviewer, "queue")) return { cards: [], page, hasNext: false };
  const rows = await db
    .select({
      id: appeals.id,
      createdAt: appeals.createdAt,
      text: appeals.text,
      appellantId: appeals.appellantId,
      appellantHandle: profiles.handle,
      actionId: appeals.actionId,
    })
    .from(appeals)
    .innerJoin(moderationActions, eq(moderationActions.id, appeals.actionId))
    .leftJoin(profiles, eq(profiles.userId, appeals.appellantId))
    .where(
      and(
        eq(appeals.status, "open"),
        reviewer.scope.operator ? undefined : isNull(moderationActions.targetVillageId),
        reviewer.scope.operator ? undefined : ne(moderationActions.action, "clear_display_name"),
        reviewer.scope.operator ? undefined : ne(moderationActions.action, "clear_avatar"),
        reviewer.scope.operator ? undefined : sql`(
          (${moderationActions.targetChatMessageId} is null and not exists (select 1 from reports cr where cr.id = ${moderationActions.reportId} and cr.chat_message_id is not null))
          OR exists (select 1 from chat_report_snapshots cs where cs.message_id = ${moderationActions.targetChatMessageId} and cs.lang in (${sql.join(reviewer.scope.langs.map(lang => sql`${lang}`), sql`, `)}))
          OR exists (select 1 from reports cr where (cr.chat_message_id = ${moderationActions.targetChatMessageId} OR cr.id = ${moderationActions.reportId}) and cr.chat_lang in (${sql.join(reviewer.scope.langs.map(lang => sql`${lang}`), sql`, `)}))
        )`,
        or(isNull(moderationActions.actorId), ne(moderationActions.actorId, reviewer.id)),
        or(isNull(appeals.appellantId), ne(appeals.appellantId, reviewer.id)),
        // Anyone who reported the entry cannot review it: they are a party to the report underlying the action. For suspensions, use the entry from the action's report.
        sql`not exists (select 1 from reports as rp where rp.reporter_id = ${reviewer.id} and (rp.entry_id = coalesce(${moderationActions.targetEntryId}, (select r2.entry_id from reports as r2 where r2.id = ${moderationActions.reportId})) OR (${moderationActions.action} = 'clear_display_name' AND rp.display_name_user_id = ${moderationActions.targetUserId}) OR (${moderationActions.action} = 'clear_avatar' AND rp.avatar_user_id = ${moderationActions.targetUserId}) OR rp.village_id = ${moderationActions.targetVillageId} OR rp.chat_message_id = coalesce(${moderationActions.targetChatMessageId}, (select r3.chat_message_id from reports r3 where r3.id = ${moderationActions.reportId}))))`,
      ),
    )
    .orderBy(asc(appeals.createdAt), asc(appeals.id))
    .limit(limit + 1)
    .offset((page - 1) * limit);
  const selected = rows.slice(0, limit);
  if (!selected.length) return { cards: [], page, hasNext: rows.length > limit };
  const actions = await db.select({ ...getTableColumns(moderationActions), entryAuthorId: entries.authorId,
    reportEntryId: reports.entryId, reportChatId: reports.chatMessageId,
  }).from(moderationActions).leftJoin(entries, eq(entries.id, moderationActions.targetEntryId))
    .leftJoin(reports, eq(reports.id, moderationActions.reportId))
    .where(inArray(moderationActions.id, selected.map(r => r.actionId)));
  const chatIdOf = (a: typeof actions[number]) => a.targetChatMessageId ?? (a.action === "suspend" ? a.reportChatId : null);
  const entryIdOf = (a: typeof actions[number]) => a.targetEntryId ?? (a.action === "suspend" ? a.reportEntryId : null);
  const entryIds = actions.flatMap(a => entryIdOf(a) === null ? [] : [entryIdOf(a)!]);
  const villageIds = [...new Set(actions.flatMap(a => a.targetVillageId === null ? [] : [a.targetVillageId]))];
  const eventIds = actions.flatMap(a => a.villageEventId === null ? [] : [a.villageEventId]);
  const chatIds = actions.flatMap(a => chatIdOf(a) === null ? [] : [chatIdOf(a)!]);
  const revisionIds = actions.flatMap(a => a.action === "fix_entry" && a.revisionId !== null ? [a.revisionId] : []);
  const [entryRows, chatRows, ownedRows, villageRows, eventRows, revisionRows, edited] = await Promise.all([
    entryIds.length ? db.select().from(entries).where(inArray(entries.id, entryIds)) : Promise.resolve([]),
    chatIds.length ? db.select({ id: chatReportSnapshots.messageId, authorId: chatReportSnapshots.authorId, lang: chatReportSnapshots.lang }).from(chatReportSnapshots).where(inArray(chatReportSnapshots.messageId, chatIds)) : Promise.resolve([]),
    villageIds.length ? db.select({ id: villageMembers.villageId }).from(villageMembers).where(and(inArray(villageMembers.villageId, villageIds), eq(villageMembers.userId, reviewer.id), eq(villageMembers.role, "owner"))) : Promise.resolve([]),
    villageIds.length ? db.select().from(villages).where(inArray(villages.id, villageIds)) : Promise.resolve([]),
    eventIds.length ? db.select().from(villageEvents).where(inArray(villageEvents.id, eventIds)) : Promise.resolve([]),
    revisionIds.length ? db.select({ id: entryRevisions.id, entryId: entryRevisions.entryId, ...reviewText(reviewContents(reviewer.id, reviewer.scope.operator, { purpose: "queue" }, reviewer.sessionId)) }).from(entryRevisions).where(inArray(entryRevisions.id, revisionIds)) : Promise.resolve([]),
    revisionCounts(db, entryIds),
  ]);
  const actionById = new Map(actions.map(a => [a.id, a]));
  const entryById = new Map(entryRows.map(e => [e.id, e]));
  const chatById = new Map(chatRows.map(c => [c.id, c]));
  const owned = new Set(ownedRows.map(v => v.id));
  const villageById = new Map(villageRows.map(v => [v.id, v]));
  const eventById = new Map(eventRows.map(e => [e.id, e]));
  const revisionById = new Map(revisionRows.map(r => [r.id, r]));
  const cards: AppealCard[] = [];
  for (const r of selected) {
    const action = actionById.get(r.actionId);
    if (!action || !isAppealable(action.action)) continue;
    const chatId = chatIdOf(action), chat = chatId === null ? undefined : chatById.get(chatId);
    const affected = action.action === "clear_avatar" || action.action === "clear_display_name" || action.action === "suspend" || action.action === "exclude_reactions" ? action.targetUserId : chatId ? chat?.authorId : action.entryAuthorId;
    if (!affected && !action.targetVillageId || action.targetVillageId !== null && owned.has(action.targetVillageId)) continue;
    const e = entryById.get(entryIdOf(action) ?? -1);
    const entry: AppealCard["entry"] = e && isSourceLang(e.lang) ? { id: e.id, threadId: e.threadId ?? e.id, kind: e.kind as "topic" | "reply", lang: e.lang, title: e.title, body: e.body, hidden: e.hiddenAt !== null, deleted: e.deletedAt !== null,
      // The body may have changed since the action. Only reviewers who can read withdrawn versions get the link.
      history: e.deletedAt === null && edited.has(e.id) && inScope(reviewer.scope, e.lang) ? historyPath(e.kind, e.id) : null } : null;
    const v = action.targetVillageId === null ? undefined : villageById.get(action.targetVillageId);
    const event = action.villageEventId === null ? undefined : eventById.get(action.villageEventId);
    const detail = event?.villageId === action.targetVillageId ? event.detail : undefined;
    const revision = action.revisionId === null ? undefined : revisionById.get(action.revisionId);
    cards.push({
      ...(action.action === "clear_village_icon" ? { avatarUrl: await avatarAppealUrl(db, action.iconMediaIdBefore) } : {}),
      ...(action.action === "clear_avatar" ? { avatarUrl: await avatarAppealUrl(db, action.avatarMediaIdBefore) } : {}),
      ...(action.action === "clear_display_name" ? { displayNames: action.displayNamesBefore } : {}),
      ...(chatId && chat?.lang ? { chat: { lang: chat.lang } } : {}),
      ...(action.targetVillageId !== null ? {
        village: v ? { name: v.name, description: v.description, slug: v.slug, language: v.language } : null,
        villageBefore: detail && typeof detail.oldName === "string" && typeof detail.oldDescription === "string" ? { name: detail.oldName, description: detail.oldDescription, slug: detail.oldSlug ?? null, language: v?.language ?? null } : null,
      } : {}),
      id: r.id, createdAt: r.createdAt, text: chatId ? "" : r.text,
      appellantHandle: chatId ? "" : r.appellantHandle ?? "?",
      action: action.action, reason: isReason(action.reason) ? action.reason : "other",
      note: chatId ? "" : action.note, actionDate: action.createdAt, until: action.until, entry,
      before: action.action === "fix_entry" && revision?.entryId === action.targetEntryId && !isPrunedRevision(revision) ? { title: revision.title, body: revision.body } : null,
    });
  }
  return { cards, page, hasNext: rows.length > limit };
}

// ---- Review ----

// reporter: the reviewer reported this entry (the reported entry for suspensions), creating a conflict of interest.
export type DecideError = "not_found" | "forbidden" | "own_action" | "own_appeal" | "reporter" | "already_decided" | "invalid_decision" | "invalid_note" | "note_required";

// Review an appeal. The reviewer must be a moderator/operator (forbidden) and neither the person who took the action nor the appellant. decision_note is required, up to 1,000 characters.
// For overturned, reverse the action only if its effect still persists. Return whether it was reversed in reversed.
export async function decideAppeal(
  db: Db,
  reviewer: Reviewer,
  appealId: number,
  input: { decision: unknown; note: unknown },
  opts: { now?: Date; chatOnly?: boolean } = {},
): Promise<{ ok: true; status: "upheld" | "overturned"; reversed: boolean } | { ok: false; error: DecideError }> {
  if (input.decision !== "upheld" && input.decision !== "overturned") return { ok: false, error: "invalid_decision" };
  const decision: "upheld" | "overturned" = input.decision;
  const note = typeof input.note === "string" ? input.note.trim() : "";
  if (hasNul(note) || [...note].length > MAX_DECISION_NOTE) return { ok: false, error: "invalid_note" };
  if (note === "") return { ok: false, error: "note_required" };
  if (!isModerator(reviewer.scope)) return { ok: false, error: "forbidden" };
  const now = opts.now ?? new Date();
  const [target] = await db.select({ villageId: moderationActions.targetVillageId, chatMessageId: moderationActions.targetChatMessageId, reportId: moderationActions.reportId }).from(appeals).innerJoin(moderationActions, eq(moderationActions.id, appeals.actionId)).where(eq(appeals.id, appealId));
  if (target?.villageId && !reviewer.scope.operator) return { ok: false, error: "forbidden" };
  let sourceChatId = target?.chatMessageId ?? null;
  if (!sourceChatId && target?.reportId !== null && target?.reportId !== undefined) {
    const [source] = await db.select({ id: reports.chatMessageId }).from(reports).where(eq(reports.id, target.reportId)); sourceChatId = source?.id ?? null;
  }
  let chatSignal: { villageId: string; seq: number } | undefined;
  const revoked = new Error("Review permission changed");
  const result = await db.transaction(async (tx) => {
    if (sourceChatId) await lockChatReportTarget(tx, sourceChatId);
    let reviewerHandle = "";
    if (target?.villageId) {
      const member = await lockVillageActor(tx, reviewer.id);
      if (!member) return { ok: false as const, error: "forbidden" as const };
      reviewerHandle = member.handle;
      await lockVillageSlugClaims(tx);
      await lockModeratedVillage(tx, target.villageId);
    }
    const [appeal] = await tx.select().from(appeals).where(eq(appeals.id, appealId)).for("update");
    if (!appeal) return { ok: false as const, error: "not_found" as const };
    if (appeal.status !== "open") return { ok: false as const, error: "already_decided" as const };
    const action = await loadAction(tx, appeal.actionId);
    if (!action) return { ok: false as const, error: "not_found" as const };
    if (opts.chatOnly && !action.chatMessageId) return { ok: false as const, error: "forbidden" as const };
    if (!await currentReviewer(tx, reviewer, "reverse")) return { ok: false as const, error: "forbidden" as const };
    // The reviewer must differ from the person who took the action. Appellants cannot review their own appeals.
    if (action.actorId === reviewer.id) return { ok: false as const, error: "own_action" as const };
    if (appeal.appellantId === reviewer.id) return { ok: false as const, error: "own_appeal" as const };
    // The person who reported the entry also cannot review it, keeping the reporting and reviewing parties separate.
    let entryId = action.targetEntryId;
    if (entryId === null && action.reportId !== null) {
      const [report] = await tx.select({ entryId: reports.entryId }).from(reports).where(eq(reports.id, action.reportId));
      entryId = report?.entryId ?? null;
    }
    if (entryId !== null) {
      const [mine] = await tx
        .select({ id: reports.id })
        .from(reports)
        .where(and(eq(reports.entryId, entryId), eq(reports.reporterId, reviewer.id)))
        .limit(1);
      if (mine) return { ok: false as const, error: "reporter" as const };
    }
    if (action.action === "clear_avatar") {
      if (!reviewer.scope.operator) return { ok: false as const, error: "forbidden" as const };
      const [mine] = await tx.select({ id: reports.id }).from(reports).where(and(eq(reports.avatarUserId, action.targetUserId!), eq(reports.reporterId, reviewer.id))).limit(1);
      if (mine) return { ok: false as const, error: "reporter" as const };
    }
    if (action.action === "clear_display_name") {
      if (!reviewer.scope.operator) return { ok: false as const, error: "forbidden" as const };
      const [mine] = await tx.select({ id: reports.id }).from(reports).where(and(eq(reports.displayNameUserId, action.targetUserId!), eq(reports.reporterId, reviewer.id))).limit(1);
      if (mine) return { ok: false as const, error: "reporter" as const };
    }
    if (action.targetVillageId !== null) {
      if (!reviewer.scope.operator || await isVillageOwner(tx, action.targetVillageId, reviewer.id)) return { ok: false as const, error: "forbidden" as const };
      const [mine] = await tx.select({ id: reports.id }).from(reports).where(and(eq(reports.villageId, action.targetVillageId), eq(reports.reporterId, reviewer.id))).limit(1);
      if (mine) return { ok: false as const, error: "reporter" as const };
    }
    if (action.chatMessageId) {
      if (!action.chatLang || !inLanguageScope(reviewer.scope, action.chatLang)) return { ok: false as const, error: "forbidden" as const };
      const [mine] = await tx.select({ id: reports.id }).from(reports).where(and(eq(reports.chatMessageId, action.chatMessageId), eq(reports.reporterId, reviewer.id))).limit(1);
      if (mine) return { ok: false as const, error: "reporter" as const };
    }
    let chatChange: ChatVisibilityChange | null = null;
    let reversed = false;
    if (decision === "overturned" && action.targetChatMessageId !== null) {
      chatChange = await prepareChatReversal(tx, { id: action.id, targetChatMessageId: action.targetChatMessageId }, reviewer.id, appeal.id, now);
      reversed = chatChange?.reversed ?? false;
    } else if (decision === "overturned") reversed = action.targetVillageId !== null
      ? await reverseVillageAction(tx, { ...action, targetVillageId: action.targetVillageId }, reviewer.id, reviewerHandle, appeal.id, now)
      : await withMarkdownRestore(() => reverseAction(tx, action, reviewer, appeal.id, now));
    // Reversal may have waited for an entry lock. Roll back even the
    // restoration itself if the reviewer's authority changed while waiting.
    if (isolatedReviewCopies() && !await currentReviewer(tx, reviewer, "reverse")) throw revoked;
    await tx
      .update(appeals)
      .set({ status: decision, decidedBy: reviewer.id, decidedAt: now, decisionNote: note, reversed: decision === "overturned" ? reversed : null })
      .where(eq(appeals.id, appeal.id));
    // Notify the appellant of the result without identifying the reviewer.
    if (appeal.appellantId) await createAppealNotification(tx, { userId: appeal.appellantId, entryId: action.targetEntryId, actionId: action.id, appealId: appeal.id, now, ...(action.targetVillageId ? { villageId: action.targetVillageId } : {}) });
    if (chatChange) chatSignal = { villageId: chatChange.villageId, seq: await finishChatVisibility(tx, chatChange, now) };
    return { ok: true as const, status: decision, reversed };
  }).catch(error => {
    if (error !== revoked) throw error;
    return { ok: false as const, error: "forbidden" as const };
  });
  if (result.ok && chatSignal) signalVillageChat(chatSignal.villageId, chatSignal.seq);
  return result;
}

// Reverse the action only if its effect still persists, returning whether it was reversed. Record the opposing action under the reviewer, with reason category other and explanation 「異議が通った」.
async function reverseAction(db: Tx, action: LoadedAction, reviewer: Reviewer, appealId: number, now: Date): Promise<boolean> {
  const reviewerId = reviewer.id;
  const copy = reviewContents(reviewerId, reviewer.scope.operator, { purpose: "reverse", appealId }, reviewer.sessionId);
  const note = `Appeal #${appealId} overturned`;
  const record = async (type: ModerationAction, target: { entryId?: number; userId?: string }, revisionId?: number) => {
    const [row] = await db
      .insert(moderationActions)
      .values({ action: type, targetEntryId: target.entryId ?? null, targetUserId: target.userId ?? null, reason: "other", note, actorId: reviewerId, revisionId: revisionId ?? null, createdAt: now })
      .returning({ id: moderationActions.id });
    return row.id;
  };
  if (action.action === "clear_avatar" && action.targetUserId) {
    const member = await lockMember(db, action.targetUserId);
    if (!member || member.avatarActionId !== action.id || !await avatarAppealUrl(db, action.avatarMediaIdBefore)) return false;
    await record("restore_avatar", { userId: action.targetUserId });
    await db.update(profiles).set({ avatarMediaId: action.avatarMediaIdBefore, avatarActionId: null }).where(eq(profiles.userId, action.targetUserId));
    return true;
  }
  if (action.action === "clear_display_name" && action.targetUserId) {
    const member = await lockMember(db, action.targetUserId);
    if (!member || member.displayNameActionId !== action.id || !action.displayNamesBefore) return false;
    await record("restore_display_name", { userId: action.targetUserId });
    await db.update(profiles).set({ ...action.displayNamesBefore, displayNameActionId: null }).where(eq(profiles.userId, action.targetUserId));
    return true;
  }
  if (action.action === "suspend" && action.targetUserId) {
    const member = await lockMember(db, action.targetUserId);
    if (!member || member.suspendedActionId !== action.id || member.suspendedUntil === null || member.suspendedUntil <= now) return false;
    await record("unsuspend", { userId: action.targetUserId });
    await db.update(profiles).set({ suspendedUntil: null, suspendedReason: null, suspendedActionId: null }).where(eq(profiles.userId, action.targetUserId));
    return true;
  }
  // Excluded stances and 「なるほど」: restore their counts only if that exclusion still persists, not if a later reversal or another exclusion replaced it.
  if (action.action === "exclude_reactions" && action.targetUserId) {
    const member = await lockMember(db, action.targetUserId);
    if (!member || member.reactionsExcludedActionId !== action.id || member.reactionsExcludedAt === null) return false;
    await record("include_reactions", { userId: action.targetUserId });
    await db.update(profiles).set({ reactionsExcludedAt: null, reactionsExcludedActionId: null }).where(eq(profiles.userId, action.targetUserId));
    return true;
  }
  if (action.targetEntryId === null) return false;
  if (action.action === "fix_entry" && action.revisionId !== null) {
    const [revision] = await db.select(reviewText(copy)).from(entryRevisions)
      .where(and(eq(entryRevisions.id, action.revisionId), eq(entryRevisions.entryId, action.targetEntryId)));
    if (!revision || isPrunedRevision(revision)) return false;
    await lockReferenceTopics(db, { entryId: action.targetEntryId, body: revision.body });
  }
  const entry = await lockEntry(db, action.targetEntryId);
  if (!entry) return false;
  // Determine whether the action's effect persists from the action history (the latest action on the entry is not an opposing action). Do not use the entry's moderation_action_id,
  // which is overwritten by actions such as restoration.
  if (action.action === "hide") {
    if (entry.deletedAt || !entry.hiddenAt) return false;
    if ((await latestEntryAction(db, entry.id, ["hide", "unhide"]))?.id !== action.id) return false;
    const id = await record("unhide", { entryId: entry.id });
    await db.update(entries).set({ hiddenAt: null, moderatedAt: now, moderationActionId: id }).where(eq(entries.id, entry.id));
    // An alternative framing changes the original question's Markdown (the list of alternative framings); emit a change for the original question too.
    await touchAltOriginal(db, entry.id, now);
    await touchReferenceTopics(db, entry.id, now);
    if (entry.sourceHash) {
      await enqueueTranslations(db, { id: entry.id, lang: entry.lang, sourceHash: entry.sourceHash }, { previousBodyLangs: await previousBodyTranslationLangs(db, entry.id), now });
      await enqueueRestoredEmbeddings(db, { id: entry.id, sourceHash: entry.sourceHash, kind: entry.kind });
    }
    return true;
  }
  // A fix of a locked question (fix_entry). Overturning puts the text back to what the fix replaced (the entry_revisions row the action recorded); the text it replaces
  // goes into a new revision (editor: the reviewer), and the cleanup is the same as for the author's edit (applyEntryEdit). unfix_entry is recorded as the reviewer's action
  // (revision_id: the new row). The lock stays.
  // It is put back only if the text that the appealed fix produced is still the current text: the produced text is what the next revision row of the entry kept (the next edit
  // wrote the text it replaced there), or the current text when there is no later edit. So a chain of fixes A then B can be overturned from the newest (B, then A: after B is put
  // back, the text is A's again), but A cannot be put back while B's text stands (reversed: false: the reviewer and the appellant are told, as for hide and delete that no longer stand).
  if (action.action === "fix_entry") {
    if (action.revisionId === null) return false;
    const [revision] = await db
      .select({ ...reviewText(copy), mentionRevision: entryRevisions.mentionRevision,
        bindings: sql<SavedMentionBinding[] | null>`${copy}->'bindings'` })
      .from(entryRevisions)
      .where(and(eq(entryRevisions.id, action.revisionId), eq(entryRevisions.entryId, entry.id)));
    if (!revision || isPrunedRevision(revision)) return false;
    const [later] = await db
      .select(reviewText(copy))
      .from(entryRevisions)
      .where(and(eq(entryRevisions.entryId, entry.id), gt(entryRevisions.id, action.revisionId)))
      .orderBy(asc(entryRevisions.id))
      .limit(1);
    const produced = later ?? { title: entry.title, body: entry.body };
    if (produced.title !== entry.title || produced.body !== entry.body) return false;
    // Nothing to put back when the current text is already the earlier one.
    if (revision.title === entry.title && revision.body === entry.body) return false;
    const bindings = revision.bindings ?? await readMentionBindings(db, entry.id, revision.mentionRevision, revision.body);
    const mentions = (await resolveSourceMentions(db, entry.body, entry.id)).targets;
    const { revisionId } = await applyEntryEdit(db, {
      entryId: entry.id,
      editorId: reviewerId,
      now,
      before: { title: entry.title, body: entry.body, sourceHash: entry.sourceHash, lang: entry.lang, hiddenAt: entry.hiddenAt, deletedAt: entry.deletedAt },
      after: { title: revision.title, body: revision.body, bindings, ...(await renderEntryHtml("topic", entry.id, revision.body, entry.lang, mentions)) },
    });
    await record("unfix_entry", { entryId: entry.id }, revisionId);
    return true;
  }
  if (action.action === "delete") {
    if (!entry.deletedAt) return false;
    if ((await latestEntryAction(db, entry.id, ["delete", "restore"]))?.id !== action.id) return false;
    const id = await record("restore", { entryId: entry.id });
    await db.update(entries).set({ deletedAt: null, moderatedAt: now, moderationActionId: id }).where(eq(entries.id, entry.id));
    // Restoration sets deleted_at to null directly, bypassing softDeleteEntry. For an alternative framing, emit a change for the original question too.
    await touchAltOriginal(db, entry.id, now);
    await touchReferenceTopics(db, entry.id, now);
    // Rebuild derivatives removed on deletion: topic aggregates for replies, sentence boundaries, and translations (do not queue while still hidden; queue when unhidden).
    // The render cache is rebuilt when displayed. Translation jobs recreate translations; manual corrections deleted earlier remain deleted and are not restored.
    if (entry.kind === "reply" && entry.threadId !== null) await recomputeThreadActivity(db, entry.threadId);
    await replaceSegments(db, entry.id, entry.body, entry.lang);
    if (!entry.hiddenAt && entry.sourceHash) {
      await enqueueTranslations(db, { id: entry.id, lang: entry.lang, sourceHash: entry.sourceHash });
      await enqueueRestoredEmbeddings(db, { id: entry.id, sourceHash: entry.sourceHash, kind: entry.kind });
    }
    return true;
  }
  return false;
}
