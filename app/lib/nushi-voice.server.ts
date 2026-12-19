import { postAskAiEnabled } from "./ai-question-config.server";
import { hasVillageAiMaterial } from "./village-ai-materials.server";
import { and, desc, eq, inArray } from "drizzle-orm";
import type { Db } from "./db/client.server";
import { profiles, villageEvents, villages } from "./db/schema";
import { isVillageOwner, lockModeratedVillage, lockVillageActor } from "./village-moderation.server";
import { villageDescriptionText } from "./villages";
import { villagesEnabled } from "./villages-enabled.server";
import { nushiInVillage, nushiVoiceEnabled, nushiAllowedInVillage } from "./nushi-config.server";
import { NUSHI_VOICE_MAX, nushiVoiceHref } from "./nushi-voice";
import type { LlmEnv } from "./llm/types";
import { NUSHI_VOICE_EVENT_ACTIONS, nushiVoiceHistory } from "./nushi-voice-history.server";
import { chatNushiInVillage } from "./chat-nushi-config.server";

export type NushiVoice = { text: string; eventId: number | null };

export { personalVoiceVillage } from "./personal-villages.server";

export async function villageNushiAvailable(db: Db, village: Parameters<typeof nushiInVillage>[0] & { id: string }, env: LlmEnv = process.env) {
  if (postAskAiEnabled(env) && nushiAllowedInVillage(village) || !village.language && !village.endedAt && ["personal", "open", "invite_public"].includes(village.kind) && await hasVillageAiMaterial(db, village.id)) return true;
  if (nushiInVillage(village, env) || chatNushiInVillage(village, env)) return true;
  if (!nushiVoiceEnabled(env)) return false;
  const [event] = await db.select({ id: villageEvents.id }).from(villageEvents)
    .where(and(eq(villageEvents.villageId, village.id), inArray(villageEvents.action, NUSHI_VOICE_EVENT_ACTIONS))).limit(1);
  return !!event;
}

export async function readNushiVoice(db: Db, villageId: string, env: LlmEnv = process.env): Promise<NushiVoice | undefined> {
  if (!nushiVoiceEnabled(env)) return;
  const [village] = await db.select({ text: villages.nushiVoice, kind: villages.kind, language: villages.language }).from(villages).where(eq(villages.id, villageId));
  if (!village || village.language || !["personal", "open", "invite_public"].includes(village.kind)) return;
  const [event] = await db.select({ id: villageEvents.id }).from(villageEvents)
    .where(and(eq(villageEvents.villageId, villageId), eq(villageEvents.action, "nushi_voice")))
    .orderBy(desc(villageEvents.id)).limit(1);
  return { text: village.text, eventId: event?.id ?? null };
}

export async function nushiVoiceCurrent(db: Db, villageId: string, voice: NushiVoice | undefined, env: LlmEnv) {
  const current = await readNushiVoice(db, villageId, env);
  return current?.text === voice?.text && current?.eventId === voice?.eventId;
}

export async function setNushiVoice(db: Db, userId: string, villageId: string, raw: unknown, env: LlmEnv = process.env) {
  if (!villagesEnabled(env) || !nushiVoiceEnabled(env)) return { ok: false as const, error: "not_found" as const };
  const text = villageDescriptionText(raw, NUSHI_VOICE_MAX);
  if (text === null) return { ok: false as const, error: "invalid_voice" as const };
  return db.transaction(async tx => {
    const actor = await lockVillageActor(tx, userId);
    if (!actor || actor.suspendedUntil && actor.suspendedUntil > new Date()) return { ok: false as const, error: "forbidden" as const };
    const village = await lockModeratedVillage(tx, villageId);
    if (!village || village.language || village.endedAt || !["personal", "open", "invite_public"].includes(village.kind)) return { ok: false as const, error: "not_found" as const };
    if (village.kind === "personal" ? village.ownerId !== userId : !await isVillageOwner(tx, village.id, userId)) return { ok: false as const, error: "forbidden" as const };
    if (village.nushiVoice !== text) {
      await tx.update(villages).set({ nushiVoice: text }).where(eq(villages.id, village.id));
      await tx.insert(villageEvents).values({ villageId, actorId: userId, actorHandle: actor.handle, action: "nushi_voice", detail: { text, oldText: village.nushiVoice } });
    }
    return { ok: true as const };
  });
}

export async function publicNushiVoice(db: Db, villageId: string, env: LlmEnv = process.env) {
  const voice = await readNushiVoice(db, villageId, env);
  if (!voice) return;
  const rows = await nushiVoiceHistory(db, [villageId]);
  return { text: voice.text, history: rows.map(({ villageId: _, ...row }) => ({ ...row, text: row.hidden ? "" : row.text })) };
}

type VoiceReference = { villageId: string; voiceEventId: number | null };

export async function nushiVoiceLinks(db: Db, references: VoiceReference[], env: LlmEnv = process.env) {
  const ids = [...new Set(references.filter(row => row.voiceEventId).map(row => row.villageId))];
  const rows = nushiVoiceEnabled(env) && ids.length
    ? await db.select({ id: villages.id, slug: villages.slug, kind: villages.kind, handle: profiles.handle }).from(villages)
      .leftJoin(profiles, eq(profiles.userId, villages.ownerId)).where(inArray(villages.id, ids))
    : [];
  const slugs = new Map(rows.map(row => [row.id, row.kind === "personal" ? row.handle && `@${row.handle}` : row.slug]));
  return ({ villageId, voiceEventId }: VoiceReference) => {
    const slug = slugs.get(villageId);
    return slug && voiceEventId ? nushiVoiceHref(slug, voiceEventId) : undefined;
  };
}
