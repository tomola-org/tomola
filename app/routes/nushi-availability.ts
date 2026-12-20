import { bodyWithinLimits } from "~/lib/body-length";
import { privateCacheMiddleware } from "~/lib/http/private-cache.server";
import { assertSameOrigin } from "~/lib/http/csrf.server";
import { and, eq, isNull } from "drizzle-orm";
import type { Route } from "./+types/nushi-availability";
import { requireMember, requireWriter } from "~/lib/auth/session.server";
import { entries, villages, profiles, villageMembers } from "~/lib/db/schema";
import { personalVillage } from "~/lib/personal-villages.server";
import { villageBySlug } from "~/lib/villages.server";
import { nushiEnabled, nushiInVillage, nushiPlaceEnabled } from "~/lib/nushi-config.server";
import { parseIdOrNull } from "~/lib/params.server";
import { publicTopicPlace } from "~/lib/visibility.server";
import { isSharedVillageKind } from "~/lib/villages";
import { callsNushi } from "~/lib/nushi-call.server";
import { hitMemberLimit, rateLimitHeaders } from "~/lib/rate-limit.server";

export async function loader({ request }: Route.LoaderArgs) {
  const { db, user, profile } = await requireMember(request);
  const rate = await hitMemberLimit(db, "mention-suggest", user.id);
  const headers = { "Cache-Control": "private, no-store" };
  if (!rate.allowed) return Response.json({ available: false }, { status: 429, headers: { ...headers, ...rateLimitHeaders(rate) } });
  const unavailable = (reason?: "village" | "topic" | "disabled") => Response.json({ available: false, ...(reason ? { reason } : {}) }, { headers });
  if (!nushiEnabled() || !nushiPlaceEnabled()) return unavailable("disabled");
  const params = new URL(request.url).searchParams;
  const thread = params.get("thread"), slug = params.get("village");
  if (thread !== null) {
    const id = parseIdOrNull(thread);
    if (id === null) return unavailable();
    const [row] = await db.select({ topic: entries, village: villages }).from(entries)
      .leftJoin(villages, eq(villages.id, entries.villageId))
      .where(and(eq(entries.id, id), eq(entries.kind, "topic"), isNull(entries.deletedAt), isNull(entries.hiddenAt), publicTopicPlace()));
    if (!row) return unavailable();
    if (!row.village || !nushiInVillage(row.village)) return unavailable("village");
    if (row.topic.nushiDisabled) return unavailable("topic");
    return Response.json({ available: true }, { headers });
  }

  const [preference] = await db.select({ defaultVillageId: profiles.defaultVillageId }).from(profiles).where(eq(profiles.userId, user.id));
  const village = slug?.startsWith("@") ? slug === `@${profile.handle}` ? await personalVillage(db, user.id) : null
    : slug ? await villageBySlug(db, slug) ?? (await db.select().from(villages).where(and(eq(villages.slug, slug.toLowerCase()), eq(villages.kind, "closed"))))[0]
    : preference?.defaultVillageId ? (await db.select().from(villages).where(eq(villages.id, preference.defaultVillageId)))[0] : null;
  if (!village) return unavailable();
  if (village.kind === "closed") {
    const [membership] = await db.select({ userId: villageMembers.userId }).from(villageMembers)
      .where(and(eq(villageMembers.villageId, village.id), eq(villageMembers.userId, user.id)));
    return unavailable(membership ? "village" : undefined);
  }
  if (village.kind === "personal" ? village.ownerId !== user.id : !isSharedVillageKind(village.kind) || !village.slug) return unavailable();
  return nushiInVillage(village) ? Response.json({ available: true }, { headers }) : unavailable("village");
}

export async function action({ request }: Route.ActionArgs) {
  assertSameOrigin(request);
  const { db, user } = await requireWriter(request);
  const rate = await hitMemberLimit(db, "mention-suggest", user.id);
  if (!rate.allowed) return Response.json({ calls: false }, { status: 429, headers: rateLimitHeaders(rate) });
  const form = await request.formData();
  const body = form.get("body");
  return Response.json({ calls: typeof body === "string" && bodyWithinLimits(body, "topic") && await callsNushi(body) }, { headers: { "Cache-Control": "private, no-store" } });
}

export const middleware = [privateCacheMiddleware];
