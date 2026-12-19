import { LocalTime } from "./local-time";
import { Form, Link } from "react-router";
import { Button } from "./ui/button";
import { Textarea } from "./ui/textarea";
import { ReportReasonSelect } from "./report-reason-select";
import { POST_AI_MATERIAL_CHARS } from "~/lib/post-ai-materials";
import type { villageMaterialPage } from "~/lib/village-ai-materials.server";
import { m } from "~/paraglide/messages.js";

export function VillageAiMaterials({ view }: { view: Awaited<ReturnType<typeof villageMaterialPage>> }) {
  if (!view || !view.owner && !view.material) return null;
  const { material, version } = view;
  return <section className="space-y-3 border-t pt-4">
    <h2 className="heading-2">{m.village_material_title()}</h2>
    <p className="ui-help">{m.village_material_notice()}</p>
    {material?.hidden && <p role="status">{m.ai_material_hidden()}</p>}
    {material && <div id="material" className="longread longread-compact break-words" dir="auto" lang={material.lang} dangerouslySetInnerHTML={{ __html: material.html }} />}
    {view.owner && <details><summary>{m.edit()}</summary><Form method="post" className="space-y-2">
      <input type="hidden" name="version" value={version} />
      <label className="block">{m.village_material_title()}<Textarea name="aiMaterial" key={version} defaultValue={material?.body ?? ""} rows={10} maxLength={POST_AI_MATERIAL_CHARS} /></label>
      <Button type="submit" name="intent" value="material-save">{m.save_changes()}</Button>
      {version > 0 && <Button type="submit" name="intent" value="material-delete" variant="outline">{m.ai_material_delete()}</Button>}
    </Form></details>}
    {view.history.length > 0 && <details key={view.before ?? 0} open={view.before !== undefined ? true : undefined}><summary>{m.history_title()}</summary>
      {view.history.map(row => <article key={row.version} className="border-t py-2"><p className="ui-meta">{row.version} · <LocalTime iso={row.createdAt.toISOString()} style="date" /> · {row.event === "edit" ? m.edit() : row.event === "hide" ? m.ai_material_hide() : m.ai_material_unhide()}</p>
        <div className="longread longread-compact break-words" dir="auto" dangerouslySetInnerHTML={{ __html: row.html }} /></article>)}
      {view.nextBefore && <Link className="underline" to={`?before=${view.nextBefore}`}>{m.page_next()}</Link>}
    </details>}
    {view.member && !view.owner && material && !material.hidden && <details><summary>{m.flag_short()}</summary><Form method="post" className="space-y-2">
      <input type="hidden" name="version" value={version} />
      <ReportReasonSelect label={m.flag_reason()} defaultValue="spam" />
      <label className="block">{m.flag_note()}<Textarea name="note" maxLength={800} /></label>
      <Button type="submit" name="intent" value="material-report">{m.flag_submit()}</Button>
    </Form></details>}
    {view.warnings && <details><summary>{m.ai_material_review_log()}</summary><pre className="whitespace-pre-wrap">{JSON.stringify(view.warnings, null, 2)}</pre></details>}
    {material?.canModerate && <div className="space-y-2">
      {view.reports.map(report => <p key={report.id} className="break-words">{report.version} · {report.reason} · {report.note}</p>)}
      <Form method="post" className="space-y-2"><input type="hidden" name="version" value={version} />
        <label className="block">{m.flag_note()}<Textarea name="note" maxLength={1000} /></label>
        {(!material.hidden || material.canRestore) && <Button type="submit" name="intent" value={material.hidden ? "material-unhide" : "material-hide"}>{material.hidden ? m.ai_material_unhide() : m.ai_material_hide()}</Button>}
        {view.reports.length > 0 && <Button type="submit" name="intent" value="material-dismiss" variant="outline">{m.village_material_dismiss()}</Button>}
      </Form>
    </div>}
  </section>;
}
