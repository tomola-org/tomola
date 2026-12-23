import { randomUUID } from "node:crypto";
import { and, desc, eq, isNull, lt, ne, or } from "drizzle-orm";
import type { Db, Tx } from "./db/client.server";
import { profiles, villages, villageAiMaterials, villageAiMaterialVersions, villageAiMaterialReports } from "./db/schema";
import { lockVillageActor, lockModeratedVillage, isVillageOwner } from "./village-moderation.server";
import { preparePostAiMaterial, POST_AI_HISTORY_PAGE_SIZE } from "./post-ai-materials.server";
import { aiVisibleMarkdown } from "./ai-visible-text.server";
import { resolvePostLanguage } from "./lang-detect";
import { inScope, type Viewer } from "./roles.server";
import { isReason } from "./moderation";

type Village = typeof villages.$inferSelect;
type Material = typeof villageAiMaterials.$inferSelect;
export async function materialVillage(db: Db, village: Village | undefined | null) {
  if (!village || village.endedAt || village.language) return false;
  if (village.kind === "personal") {
    const [owner] = await db.select({ id: profiles.userId }).from(profiles).where(eq(profiles.userId, village.ownerId!));
    return !!owner;
  }
  return !!village.slug && ["open", "invite_public"].includes(village.kind);
}
export const materialOwner = (db: Db, village: Village, userId: string) =>
  village.kind === "personal" ? Promise.resolve(village.ownerId === userId) : isVillageOwner(db, village.id, userId);

export function materialModerator(viewer: Viewer, material: Material, owner: boolean) {
  return !owner && inScope(viewer.scope, material.lang) && (material.lang !== "other" || viewer.scope.operator);
}
export async function hasVillageAiMaterial(db: Db, villageId: string) {
  const [row] = await db.select({ id: villageAiMaterials.villageId }).from(villageAiMaterials)
    .where(and(eq(villageAiMaterials.villageId, villageId), isNull(villageAiMaterials.hiddenAt), ne(villageAiMaterials.body, "")));
  return !!row;
}
export async function readVillageAiMaterial(db: Db, villageId: string, viewer?: Viewer | null) {
  const [village] = await db.select().from(villages).where(eq(villages.id, villageId));
  if (!await materialVillage(db, village)) return null;
  const [material] = await db.select().from(villageAiMaterials).where(eq(villageAiMaterials.villageId, villageId));
  if (!material) return null;
  const owner = !!viewer && await materialOwner(db, village!, viewer.userId);
  const canModerate = !!viewer && materialModerator(viewer, material, owner);
  if ((!material.body || material.hiddenAt) && !owner && !canModerate) return null;
  return { ...material, ...await aiVisibleMarkdown(material.body), canModerate,
    canRestore: !!material.body && canModerate && (!material.operatorHidden || !!viewer?.scope.operator) };
}
const fail = (error: "not_found" | "forbidden" | "invalid" | "conflict") => ({ ok: false as const, error });
type Change = { intent: string; version: number; body: string; note: string; reason: unknown; enabled: boolean };
export const isMaterialModeration = (intent: string) => ["hide", "unhide", "dismiss"].includes(intent);
export async function changeVillageAiMaterial(db: Db, viewer: Viewer, villageId: string, input: Change, privileged?: (tx: Tx) => Promise<void>) {
  const prepared = input.intent === "save" ? await preparePostAiMaterial(input.body) : null;
  if (input.intent === "save" && !prepared) return fail("invalid");
  const detection = prepared ? await resolvePostLanguage(prepared.text, undefined, "en") : null;
  return db.transaction(async tx => {
    const actor = await lockVillageActor(tx, viewer.userId);
    if (!actor || actor.suspendedUntil && actor.suspendedUntil > new Date()) return fail("forbidden");
    const village = await lockModeratedVillage(tx, villageId);
    if (!await materialVillage(tx, village)) return fail("not_found");
    const owner = await materialOwner(tx, village!, viewer.userId);
    if (input.intent === "cross") {
      if (!owner || village!.kind !== "personal") return fail("forbidden");
      await tx.update(villages).set({ nushiCrossVillage: input.enabled }).where(eq(villages.id, villageId));
      return { ok: true as const };
    }
    const [old] = await tx.select().from(villageAiMaterials).where(eq(villageAiMaterials.villageId, villageId));
    if ((old?.version ?? 0) !== input.version) return fail("conflict");
    const version = input.version + 1, now = new Date();
    if (input.intent === "save" || input.intent === "delete") {
      if (!owner) return fail("forbidden");
      if (!prepared) {
        if (old?.hiddenAt) {
          await tx.delete(villageAiMaterialVersions).where(eq(villageAiMaterialVersions.villageId, villageId));
          await tx.update(villageAiMaterials).set({ body: "", version, updatedAt: now }).where(eq(villageAiMaterials.villageId, villageId));
        } else {
          await tx.delete(villageAiMaterials).where(eq(villageAiMaterials.villageId, villageId));
          await tx.update(villageAiMaterialReports).set({ status: "resolved", handledAt: now }).where(and(eq(villageAiMaterialReports.villageId, villageId), eq(villageAiMaterialReports.status, "open")));
        }
        return { ok: true as const };
      }
      const lang = detection?.langSource === "default" ? "other" : detection!.lang;
      const langCode = lang === "other" && detection?.langSource !== "default" ? detection!.langCode : null;
      const values = { body: prepared.body, lang, langCode, version, updatedAt: now };
      await tx.insert(villageAiMaterials).values({ villageId, ...values }).onConflictDoUpdate({
        target: villageAiMaterials.villageId, set: { ...values, ...(!old?.body ? { instanceId: randomUUID() } : {}) },
      });
      await tx.insert(villageAiMaterialVersions).values({ villageId, version, body: prepared.body, actorId: viewer.userId, instructionWarnings: prepared.warnings });
      return { ok: true as const, warnings: prepared.warnings };
    }
    if (!old?.body) return fail("not_found");
    if (input.intent === "report") {
      if (owner || old.hiddenAt) return fail("forbidden");
      if (!isReason(input.reason) || input.note.length > 800) return fail("invalid");
      await tx.insert(villageAiMaterialReports).values({ villageId, version: old.version, reporterId: viewer.userId, reason: input.reason, note: input.note }).onConflictDoNothing();
      return { ok: true as const };
    }
    if (!isMaterialModeration(input.intent) || !materialModerator(viewer, old, owner) || !privileged) return fail("forbidden");
    if (input.intent === "unhide" && old.operatorHidden && !viewer.scope.operator) return fail("forbidden");
    await privileged(tx);
    if (input.intent !== "dismiss") {
      const hide = input.intent === "hide";
      if (hide === !!old.hiddenAt) return fail("conflict");
      if (!input.note.trim() || input.note.length > 1000) return fail("invalid");
      await tx.update(villageAiMaterials).set({ hiddenAt: hide ? now : null, operatorHidden: hide && viewer.scope.operator, version, updatedAt: now }).where(eq(villageAiMaterials.villageId, villageId));
      await tx.insert(villageAiMaterialVersions).values({ villageId, version, body: old.body, actorId: viewer.userId, event: hide ? "hide" : "unhide", note: input.note });
    }
    if (input.intent !== "unhide") await tx.update(villageAiMaterialReports).set({ status: input.intent === "hide" ? "resolved" : "dismissed", handledBy: viewer.userId, handledAt: now })
      .where(and(eq(villageAiMaterialReports.villageId, villageId), eq(villageAiMaterialReports.status, "open")));
    return { ok: true as const };
  });
}
export async function villageMaterialPage(db: Db, village: Village, viewer: Viewer | null, before?: number) {
  if (!await materialVillage(db, village)) return null;
  const owner = !!viewer && await materialOwner(db, village, viewer.userId);
  const material = await readVillageAiMaterial(db, village.id, viewer);
  const rows = material ? await db.select({ version: villageAiMaterialVersions.version, body: villageAiMaterialVersions.body, event: villageAiMaterialVersions.event, createdAt: villageAiMaterialVersions.createdAt })
    .from(villageAiMaterialVersions).where(and(eq(villageAiMaterialVersions.villageId, village.id), before === undefined ? undefined : lt(villageAiMaterialVersions.version, before)))
    .orderBy(desc(villageAiMaterialVersions.version)).limit(POST_AI_HISTORY_PAGE_SIZE + 1) : [];
  const page = rows.slice(0, POST_AI_HISTORY_PAGE_SIZE);
  const warnings = material && viewer?.scope.operator ? await db.select({ version: villageAiMaterialVersions.version, rules: villageAiMaterialVersions.instructionWarnings })
    .from(villageAiMaterialVersions).where(eq(villageAiMaterialVersions.villageId, village.id)).orderBy(desc(villageAiMaterialVersions.version)).limit(POST_AI_HISTORY_PAGE_SIZE) : null;
  const reports = material?.canModerate ? await db.select({ id: villageAiMaterialReports.id, reason: villageAiMaterialReports.reason, note: villageAiMaterialReports.note, version: villageAiMaterialReports.version })
    .from(villageAiMaterialReports).where(and(eq(villageAiMaterialReports.villageId, village.id), eq(villageAiMaterialReports.status, "open"))) : [];
  return { owner, member: !!viewer, version: material?.version ?? 0, material: material ? { body: owner ? material.body : "", html: material.html, lang: material.langCode ?? material.lang, hidden: !!material.hiddenAt, canModerate: material.canModerate, canRestore: material.canRestore } : null,
    history: await Promise.all(page.map(async ({ body, ...row }) => ({ ...row, html: (await aiVisibleMarkdown(body)).html }))),
    before, nextBefore: rows.length > page.length ? page.at(-1)!.version : null, reports, warnings };
}
export async function exportVillageAiMaterials(db: Db, userId: string) {
  const materials = await db.select({ material: villageAiMaterials }).from(villageAiMaterials).innerJoin(villages, eq(villages.id, villageAiMaterials.villageId))
    .where(and(eq(villages.kind, "personal"), eq(villages.ownerId, userId)));
  const versions = await db.select({ village_id: villageAiMaterialVersions.villageId, version: villageAiMaterialVersions.version, body: villageAiMaterialVersions.body, event: villageAiMaterialVersions.event, created_at: villageAiMaterialVersions.createdAt })
    .from(villageAiMaterialVersions).innerJoin(villages, eq(villages.id, villageAiMaterialVersions.villageId))
    .where(or(and(eq(villageAiMaterialVersions.actorId, userId), eq(villageAiMaterialVersions.event, "edit")), and(eq(villages.kind, "personal"), eq(villages.ownerId, userId))));
  return { materials: materials.map(({ material }) => ({ village_id: material.villageId, body: material.body, version: material.version, lang: material.lang, lang_code: material.langCode, hidden: !!material.hiddenAt, updated_at: material.updatedAt })), versions };
}
