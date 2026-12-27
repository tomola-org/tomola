// The same writing and choices travel together on recovery and when switching
// copies. Supplements, signatures, account IDs and submission tokens stay out.
const fields = new Set(["title", "body", "lang", "asksStance", "stanceTag", "intro", "village", "villageExplicit", "altOf", "editVersion"]);

export function snapshotOf(data: FormData): string {
  const entries: [string, string][] = [];
  for (const name of fields) {
    const value = data.get(name);
    if (typeof value === "string") entries.push([name, name === "village" && data.get("villageExplicit") === "0" ? "" : value]);
  }
  return JSON.stringify(entries);
}

export function unpack(snapshot: string): FormData {
  const form = new FormData();
  for (const [name, value] of JSON.parse(snapshot) as [string, string][]) {
    if (fields.has(name) && typeof value === "string") form.append(name, value);
  }
  return form;
}

// The current route supplies the response target. Device recovery must not
// grant a different target or change the revision submitted with an edit.
export function autosaveFields(data: FormData): FormData {
  const form = new FormData();
  for (const [name, value] of data) {
    if (name === "responseTo" || (fields.has(name) && name !== "editVersion")) form.append(name, value);
  }
  return form;
}

export type DraftOptions = { lang: string; asksStance: boolean; asIntroduction?: boolean; stanceTag?: string | null; village?: string | null };

// The form may have changed before either lazy helper started. Derive the
// acknowledged choices from the loaded revision, including unchecked boxes.
export function applyDraftOptions(form: FormData, options: DraftOptions) {
  form.set("lang", options.lang);
  if (options.asksStance) form.set("asksStance", "1");
  else form.delete("asksStance");
  if (options.asIntroduction) form.set("intro", "1");
  else form.delete("intro");
  if (form.has("stanceTag")) form.set("stanceTag", options.stanceTag ?? "");
  if (form.has("village")) {
    form.set("village", options.village ?? "");
    form.set("villageExplicit", options.village == null ? "0" : "1");
  }
}
