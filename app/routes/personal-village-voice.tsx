import { and, eq, isNull } from "drizzle-orm";
import { entries } from "~/lib/db/schema";
import { publicTopicPlace } from "~/lib/visibility.server";
import { VillageAiMaterials } from "~/components/village-ai-materials";
import { villageMaterialPage, hasVillageAiMaterial } from "~/lib/village-ai-materials.server";
import { villageMaterialAction } from "~/lib/village-ai-material-action.server";
import { postAskAiEnabled } from "~/lib/ai-question-config.server";
import { data, Form, Link, redirect } from "react-router";
import type { Route } from "./+types/personal-village-voice";
import { NushiVoicePublic, NushiVoiceSetting } from "~/components/nushi-voice";
import { VillageReportForm } from "~/components/village-moderation";
import { Button } from "~/components/ui/button";
import { getReader, requireWriter } from "~/lib/auth/session.server";
import { assertSameOrigin } from "~/lib/http/csrf.server";
import { enforceMemberLimit } from "~/lib/http/limits.server";
import { nushiAllowedInVillage, nushiEnabled, nushiVoiceEnabled } from "~/lib/nushi-config.server";
import { chatNushiEnabled } from "~/lib/chat-nushi-config.server";
import { personalVoiceVillage, publicNushiVoice, setNushiVoice } from "~/lib/nushi-voice.server";
import { createVillageReport, openVillageReportTargets } from "~/lib/village-moderation.server";
import { villagesEnabled } from "~/lib/villages-enabled.server";
import { readingHeaders } from "~/lib/public-reading.server";
import { getViewer } from "~/lib/roles.server";
import { m } from "~/paraglide/messages.js";

export function headers() { return readingHeaders(); }
export function meta() { return [{ title: m.nushi_voice_title() }]; }
const gate = () => { if (!villagesEnabled()) throw data("Not found", { status: 404 }); };

export async function loader({ request, params }: Route.LoaderArgs) {
  gate();
  const { db, user } = await getReader(request);
  const village = await personalVoiceVillage(db, params.handle);
  if (!village) throw data("Not found", { status: 404 });
  const owner = user?.id === village.ownerId;
  const voice = await publicNushiVoice(db, village.id);
  const material = await villageMaterialPage(db, village, user ? await getViewer(db, user) : null, Number(new URL(request.url).searchParams.get("before")) || undefined);
  if (!owner && !voice?.history.length && !material?.material && !await hasVillageAiMaterial(db, village.id)) {
    if (!user || !nushiAllowedInVillage(village) || !(nushiEnabled() || postAskAiEnabled())) throw data("Not found", { status: 404 });
    const [topic] = await db.select({ id: entries.id }).from(entries).where(and(eq(entries.villageId, village.id), eq(entries.authorId, village.ownerId!), eq(entries.kind, "topic"), isNull(entries.hiddenAt), isNull(entries.deletedAt), publicTopicPlace())).limit(1);
    if (!topic) throw data("Not found", { status: 404 });
  }
  return { material, crossVillage: village.nushiCrossVillage, voice, handle: village.slug.slice(1), owner, ended: !!village.endedAt,
    setting: owner && (nushiEnabled() || chatNushiEnabled() || postAskAiEnabled()) ? { id: village.id, enabled: village.nushiEnabled !== false } : null,
    operator: user ? (await getViewer(db, user)).scope.operator : false,
    reported: user ? await openVillageReportTargets(db, village.id, user.id) : null };
}

export async function action({ request, params }: Route.ActionArgs) {
  gate();
  assertSameOrigin(request);
  const { db, user } = await requireWriter(request);
  const village = await personalVoiceVillage(db, params.handle);
  if (!village) throw data("Not found", { status: 404 });
  const form = await request.formData(), intent = form.get("intent");
  if (typeof intent === "string" && intent.startsWith("material-")) return villageMaterialAction(db, user, village.id, request, form);
  if (intent === "flag") {
    if (!nushiVoiceEnabled()) throw data("Not found", { status: 404 });
    await enforceMemberLimit(db, "report", user.id);
    const result = await createVillageReport(db, user.id, { slug: village.slug, target: form.get("target"), voiceEventId: form.get("voiceEventId"), reason: form.get("reason"), note: form.get("note") });
    if (!result.ok) return data({ error: result.error }, { status: result.error === "forbidden" ? 403 : 400 });
    return { reported: true };
  }
  if (intent !== "nushi-voice" && intent !== "nushi-voice-clear") throw data("Bad request", { status: 400 });
  await enforceMemberLimit(db, "edit", user.id);
  const result = await setNushiVoice(db, user.id, village.id, intent === "nushi-voice-clear" ? "" : form.get("voice"));
  if (!result.ok) return data({ error: result.error }, { status: result.error === "forbidden" ? 403 : result.error === "not_found" ? 404 : 400 });
  throw redirect(`/v/personal/${params.handle}?manage=1#nushi-voice`);
}

export default function PersonalVillageVoice({ loaderData: value, actionData }: Route.ComponentProps) {
  return <main className="space-y-4">
    <h1 className="heading-1">{m.village_personal_destination({ handle: value.handle })}</h1>
    <Link className="underline" to={`/u/${value.handle}#village`}>{m.village_posts_tab()}</Link>
    <p className="ui-help">{m.nushi_private_identity()}</p>
    {actionData && "error" in actionData && <p role="alert">{actionData.error === "invalid_voice" ? m.nushi_voice_invalid() : m.flag_error()}</p>}
    {actionData && "reported" in actionData && <p role="status">{m.flag_thanks()}</p>}
    {value.voice && <NushiVoicePublic voice={value.voice} />}
    {value.owner && !value.ended && <details id="village-management" open><summary className="cursor-pointer underline">{m.village_manage()}</summary>
      {value.setting && <Form method="post" action="/nushi/action" className="space-y-2 ui-help"><input type="hidden" name="intent" value="village" /><input type="hidden" name="villageId" value={value.setting.id} /><input type="hidden" name="returnTo" value={`/v/personal/${value.handle}`} /><label><input type="checkbox" name="enabled" value="1" defaultChecked={value.setting.enabled} /> {m.nushi_enable()}</label><Button type="submit" variant="outline">{m.save_changes()}</Button></Form>}
      {value.voice && <NushiVoiceSetting text={value.voice.text} />}
      <Form method="post" className="space-y-2"><label><input type="checkbox" name="enabled" value="1" defaultChecked={value.crossVillage} /> {m.village_material_cross()}</label><p className="ui-help">{m.village_material_cross_help()}</p><Button name="intent" value="material-cross" type="submit">{m.save_changes()}</Button></Form>
    </details>}
    {actionData && "materialSaved" in actionData && <p role="status">{actionData.instructionWarning ? m.ai_material_instruction_warning() : m.ai_material_saved()}</p>}
    <VillageAiMaterials view={value.material} />
    {value.operator && !value.owner && <Link className="underline" to={`/mod/village/@${value.handle}`}>{m.village_mod_link()}</Link>}
    {!value.owner && value.reported && value.voice && <VillageReportForm reported={value.reported} voiceOnly voiceHistory={value.voice.history} />}
  </main>;
}
