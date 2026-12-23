import { data } from "react-router";
import type { Db } from "./db/client.server";
import { changeVillageAiMaterial, isMaterialModeration } from "./village-ai-materials.server";
import { getRequestViewer, redirectUnverifiedOperator, requirePrivilegedWriteSession } from "./auth/session.server";
import { isModerator } from "./roles.server";
import { enforceMemberLimit } from "./http/limits.server";

export async function villageMaterialAction(db: Db, user: { id: string; email: string }, villageId: string, request: Request, form: FormData) {
  const intent = String(form.get("intent")).slice("material-".length);
  const version = Number(form.get("version"));
  if (!Number.isSafeInteger(version) || version < 0) throw data("Invalid", { status: 400 });
  const viewer = await getRequestViewer(request);
  const moderating = isMaterialModeration(intent);
  if (moderating && !isModerator(viewer.scope)) await redirectUnverifiedOperator(request);
  await enforceMemberLimit(db, intent === "report" ? "report" : "edit", user.id);
  const result = await changeVillageAiMaterial(db, viewer, villageId, {
    intent, version, body: String(form.get("aiMaterial") ?? ""), reason: form.get("reason"), note: String(form.get("note") ?? ""), enabled: form.get("enabled") === "1",
  }, async () => requirePrivilegedWriteSession(request));
  // An assigned moderator may still need operator access for this language or an operator hide.
  if (moderating && !result.ok && result.error === "forbidden") await redirectUnverifiedOperator(request);
  if (!result.ok) throw data(result.error, { status: result.error === "forbidden" ? 403 : result.error === "not_found" ? 404 : result.error === "conflict" ? 409 : 400 });
  return { materialSaved: true, instructionWarning: "warnings" in result && !!result.warnings?.length };
}
