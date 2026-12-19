import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "~/lib/db/client.server";
import { entries, entryReferences, notifications } from "~/lib/db/schema";
import { displayNameFields, loadDisplayNames } from "~/lib/display-names.server";
import { siteUrl } from "~/lib/md/urls.server";
import { isContentKind } from "~/lib/notifications";
import { listNotifications, type NotificationItem } from "~/lib/notifications.server";
import { loadReplyLocations } from "~/lib/reply-locations.server";
import { parseResponsePost } from "~/lib/response-post.server";
import { publicTopicPlace } from "~/lib/visibility.server";
import type { McpPrincipal } from "./auth.server";

const noReply = { ownerRepliedDirectly: false, ownerRepliedInThread: false };

// Use the database's timestamp precision and ID tie-breaker for reply order.
// Response notifications refer to the new topic, not the source discussion.
async function ownerReplyStatus(db: Db, userId: string, items: NotificationItem[]) {
  if (!items.length) return new Map<number, typeof noReply>();
  const target = alias(entries, "notice_target");
  const reply = alias(entries, "owner_reply");
  const response = alias(entries, "owner_response");
  const responseNotice = alias(notifications, "response_notice");
  const thread = sql<number>`case when ${notifications.kind} = 'response_to_topic' then ${target.id}
    else coalesce(${notifications.threadId}, ${target.threadId}, ${target.id}) end`;
  const directReplies = db.select({ one: sql`1` }).from(reply).where(and(
    eq(reply.threadId, thread), eq(reply.kind, "reply"), eq(reply.authorId, userId),
    isNull(reply.deletedAt), isNull(reply.hiddenAt),
    sql`(${target.id} = ${thread} or ${reply.parentId} = ${target.id})`,
  ));
  // A browser-created response topic records its source in the response notice.
  const responseTopics = db.select({ one: sql`1` }).from(responseNotice)
    .innerJoin(response, eq(response.id, responseNotice.entryId))
    .where(and(eq(responseNotice.kind, "response_to_topic"), eq(responseNotice.threadId, target.id), eq(responseNotice.userId, target.authorId),
      eq(response.authorId, userId), eq(response.kind, "topic"), isNull(response.deletedAt), isNull(response.hiddenAt), publicTopicPlace(response)));
  const laterReplies = db.select({ one: sql`1` }).from(reply).where(and(
    eq(reply.threadId, thread), eq(reply.kind, "reply"), eq(reply.authorId, userId),
    isNull(reply.deletedAt), isNull(reply.hiddenAt),
    sql`case when ${notifications.kind} = 'followed_thread' or (${notifications.kind} = 'mention' and ${target.id} = ${thread})
      then ${reply.createdAt} >= ${notifications.createdAt}
      else (${reply.createdAt}, ${reply.id}) > (${target.createdAt}, ${target.id}) end`,
  ));
  const rows = await db.select({
    id: notifications.id,
    ownerRepliedDirectly: sql<boolean>`case when ${notifications.kind} = 'followed_thread' then false
      when ${notifications.kind} = 'mention' and ${target.id} = ${thread} then exists (${directReplies}) or exists (${responseTopics})
      else exists (${directReplies}) end`.mapWith(Boolean),
    ownerRepliedInThread: sql<boolean>`exists (${laterReplies})`.mapWith(Boolean),
  }).from(notifications).leftJoin(target, eq(target.id, notifications.entryId))
    .where(and(eq(notifications.userId, userId), inArray(notifications.id, items.map(item => item.id))));
  const statuses = new Map(rows.map(({ id, ...status }) => [id, status]));
  // Response notices expire. The current public response opening can still
  // identify the source topic through the indexed original-post references.
  const mentions = items.filter(item => item.kind === "mention" && item.entryId !== null &&
    item.entryId === item.threadId && !statuses.get(item.id)?.ownerRepliedDirectly);
  if (mentions.length) {
    const candidates = await db.select({ body: entries.body, targetId: entryReferences.targetEntryId })
      .from(entryReferences).innerJoin(entries, eq(entries.id, entryReferences.sourceEntryId))
      .where(and(inArray(entryReferences.targetEntryId, mentions.map(item => item.entryId!)),
        eq(entries.kind, "topic"), eq(entries.authorId, userId), isNull(entries.deletedAt), isNull(entries.hiddenAt), publicTopicPlace()));
    const responded = new Set(candidates.filter(row => parseResponsePost(row.body)?.topicId === row.targetId).map(row => row.targetId));
    for (const item of mentions) {
      const status = statuses.get(item.id);
      if (status && responded.has(item.entryId!)) status.ownerRepliedDirectly = true;
    }
  }
  return statuses;
}

export async function memberActivityNotifications(db: Db, principal: McpPrincipal, page: number, includeChatNotifications: boolean) {
  const chatNotificationsIncluded = includeChatNotifications && principal.credential.kind === "oauth";
  const result = await listNotifications(db, principal.userId, { page, chatScope: chatNotificationsIncluded ? "shared-public" : "none" });
  const items = result.items.filter(item => isContentKind(item.kind) ||
    (chatNotificationsIncluded && (item.kind === "chat_mention" || item.kind === "chat_reply") && item.chat));
  const visible = items.filter(item => !item.unavailable);
  const content = visible.filter(item => isContentKind(item.kind));
  const replies = content.filter(item => item.kind !== "response_to_topic" && item.kind !== "followed_thread" &&
    item.threadId !== null && item.entryId !== null && item.threadId !== item.entryId);
  const [names, locations, statuses] = await Promise.all([
    loadDisplayNames(db, visible.map(item => item.actorHandle)),
    loadReplyLocations(db, [...new Set(replies.map(item => item.threadId!))], replies.map(item => item.entryId!)),
    ownerReplyStatus(db, principal.userId, content),
  ]);
  function openUrl(item: NotificationItem) {
    if (item.unavailable) return null;
    if (item.kind === "response_to_topic") return item.entryId === null ? null : siteUrl(`/t/${item.entryId}`);
    if (item.kind === "followed_thread" && item.followedHref) return siteUrl(item.followedHref);
    if (item.threadId === null) return null;
    if (item.kind === "followed_thread" || item.entryId === item.threadId) return siteUrl(`/t/${item.threadId}`);
    const location = item.entryId === null ? undefined : locations.get(item.entryId);
    return location?.state === "visible" ? siteUrl(location.href) : null;
  }
  // Explicit projections keep private records, identifiers and message bodies out of the response.
  return {
    items: items.map(item => {
      const actor = { actor: item.actorHandle, ...displayNameFields(item.unavailable ? undefined : names.get(item.actorHandle ?? "")) };
      if (item.chat) return { kind: item.kind, at: item.createdAt.toISOString(), unavailable: false, ...actor,
        villageSlug: item.chat.slug, villageName: item.chat.name, openUrl: siteUrl(`/v/${item.chat.slug}/chat`) };
      return { kind: item.kind, at: item.createdAt.toISOString(), unavailable: item.unavailable, ...actor,
        title: item.topicTitle, threadId: item.threadId, entryId: item.entryId, count: item.count, openUrl: openUrl(item),
        ...(item.unavailable ? noReply : statuses.get(item.id) ?? noReply) };
    }),
    page: result.page, hasNext: result.hasNext, chatNotificationsIncluded,
  };
}
