import { entryFieldError } from "~/lib/entry-field-error";
import { FieldLabel } from "~/components/ui/field";
import { Textarea } from "~/components/ui/textarea";
import { Link } from "react-router";
import { lazy, Suspense, useId, useState, type ComponentType, type ReactNode } from "react";
import { QuietBoundary, usePageReady } from "~/components/quiet-boundary";
import { EntryFields, EntryLanguage, entryErrorMessage, type BodyEditorProps } from "~/components/entry-fields";
import { DraftKeeper } from "~/components/draft-keeper";
import { orBlank } from "~/lib/local-draft";
import { usePrehydrationTextarea } from "~/lib/prehydration-input";
import { PostSettings } from "~/components/post-settings";
import { StanceTagSelect } from "~/components/stance-tag";
import { TitleField } from "~/components/title-field";
import type { EditableEntry } from "~/lib/entries.server";
import { languageLabel } from "~/lib/language-label";
import { LANG_LABELS, isLang } from "~/lib/languages";
import { isStanceTag, type StanceTag } from "~/lib/stances";
import { m } from "~/paraglide/messages.js";
import { EntryForm, SendButton } from "~/components/entry-form";
import { WriteActions } from "~/components/write-actions";

const AiImport = lazy(() => import("~/components/edit-ai-import"));

// Shared author editor; moderator typo corrections keep the source language fixed.
// warning: the notice below the title (a question becomes uneditable once a stance is recorded; the typo-correction notice). stanceTag: reply-tag choices, only when editing a reply to a question; current is its existing tag.
// values: input returned after a validation error, preserving it even when JavaScript is disabled and the page reloads.
export function EntryEditForm({
  entry,
  error,
  values,
  heading,
  cancelTo,
  warning,
  stanceTag,
  fixNote,
  baseSourceHash,
  editVersion,
  conflict,
  errorText,
  BodyEditor,
  bodyAccessory,
  writingHelp,
  keeper,
  destination,
}: {
  // asksStance: a question keeps its title, so the field is required for it.
  entry: Pick<EditableEntry, "kind" | "lang" | "title" | "body"> & { asksStance?: boolean };
  error?: string;
  values?: { title: string; body: string; lang?: string; note?: string; stanceTag?: StanceTag | null; editVersion?: string };
  heading: string;
  cancelTo: string;
  warning?: string;
  stanceTag?: { current: StanceTag | null };
  // Moderator typo corrections to a locked question: show a required explanation of what was corrected.
  fixNote?: boolean;
  // The base of a moderator's fix: the hash of the text the form was opened on. It is sent back, and a changed text makes the fix stale (fixEntry). The form is keyed by it,
  // so that when the text changed (a reload after a stale fix) the fields start again from the current text instead of keeping what was typed over the old one.
  baseSourceHash?: string;
  editVersion?: string;
  conflict?: { message: string; label: string; href: string };
  // The screen may supply the error wording: a typo-correction error can concern either the moderation action or the post. Otherwise use entryErrorMessage.
  errorText?: string;
  BodyEditor?: ComponentType<BodyEditorProps>;
  bodyAccessory?: ReactNode;
  writingHelp?: ReactNode;
  // Names the local copy of the unsent edit (the owner and the entry); the screen starts from the saved text.
  keeper?: { owner: string; scope: string };
  destination?: ReactNode;
}) {
  const errorId = useId();
  const noteId = `${errorId}-note`;
  const noteRef = usePrehydrationTextarea(fixNote && values?.note ? noteId : undefined);
  const ready = usePageReady();
  const [candidate, setCandidate] = useState("");
  const [restoredTag, setRestoredTag] = useState<{ tag: StanceTag | null; round: number }>();
  const [lang, setLang] = useState(values?.lang ?? entry.lang);
  // Loader revalidation must not advance the base under the member's unsent text.
  const [opened] = useState(() => ({ ...entry, editVersion: values?.editVersion ?? editVersion,
    options: { lang: entry.lang, stanceTag: stanceTag?.current, asksStance: false } }));
  const base = fixNote ? entry : opened;
  const long = entry.kind === "topic";
  const status = error && <p id={errorId} role="alert" className="text-destructive">{conflict?.message ?? errorText ?? entryErrorMessage(error, entry.kind)}{conflict && <> <a className="underline" href={conflict.href} target="_blank" rel="noreferrer noopener">{conflict.label}</a></>}</p>;
  const actions = <>
    <SendButton>{m.save_changes()}</SendButton>
    {/* Leaving with unsaved changes asks first through the form's guard. */}
    <Link to={cancelTo} className="ui-meta underline">{m.cancel()}</Link>
  </>;
  return (
    <main className="space-y-4">
      <h1 className="text-2xl font-bold">{heading}</h1>
      {fixNote && <p className="ui-meta text-muted-foreground">{m.original_lang({ lang: languageLabel(entry.lang) })}</p>}
      <EntryForm protectUnsaved="edit" unsavedInitialValues={{ title: base.title, body: base.body, lang: base.lang, stanceTag: stanceTag?.current ?? "" }} method="post" className="space-y-3" key={baseSourceHash}>
        {baseSourceHash !== undefined && <input type="hidden" name="sourceHash" value={baseSourceHash} />}
        {opened.editVersion !== undefined && <input type="hidden" name="editVersion" value={opened.editVersion} />}
        {keeper && <DraftKeeper {...keeper} options={opened.options} refused={error ? values : undefined} onSwitch={fields => {
          const tag = fields?.get("stanceTag");
          if (tag === "" || isStanceTag(tag)) setRestoredTag(previous => ({ tag: tag || null, round: (previous?.round ?? 0) + 1 }));
        }} startTitle={entry.kind === "topic" ? orBlank(base.title) : undefined} startBody={base.body} />}
        {destination}
        {entry.kind === "topic" && <TitleField error={error} errorId={errorId} required={entry.asksStance === true} defaultValue={values?.title ?? entry.title ?? undefined} />}
        {warning && <p className="ui-help text-muted-foreground">{warning}</p>}
        {long && <WriteActions status={status}>{actions}</WriteActions>}
        <EntryFields previewKind={entry.kind} error={error} errorId={errorId} fixedLang={fixNote ? entry.lang : undefined} defaultLang={entry.lang} selectedLang={values?.lang} defaultBody={values?.body ?? entry.body} BodyEditor={BodyEditor} bodyAccessory={bodyAccessory} writingHelp={writingHelp} showLanguage={false} tall={long} previewLanguage={lang} />
        {!fixNote && <PostSettings summary={(long ? m.post_summary_lang : m.reply_summary_lang)({ lang: lang === "other" ? m.source_language_other() : isLang(lang) ? LANG_LABELS[lang] : lang })} open={error === "invalid_lang"}>
          <EntryLanguage error={error} errorId={errorId} defaultLang={entry.lang} value={lang} onChange={setLang} />
        </PostSettings>}
        {!fixNote && ready && <QuietBoundary><Suspense fallback={null}><AiImport candidate={candidate} onCandidateChange={setCandidate} /></Suspense></QuietBoundary>}
        {stanceTag && <StanceTagSelect key={restoredTag?.round} error={error} errorId={errorId} defaultValue={restoredTag !== undefined ? restoredTag.tag : values?.stanceTag === undefined ? stanceTag.current : values.stanceTag} />}
        {fixNote && (
          <FieldLabel className="w-full flex-col items-start">
            {m.mod_fix_note()}
            <Textarea {...entryFieldError(error, "note", errorId)} ref={noteRef} id={noteId} dir="auto" name="note" required rows={2} maxLength={500} defaultValue={values?.note ?? ""} />
          </FieldLabel>
        )}
        {!long && <>{status}<div className="flex items-center gap-4">{actions}</div></>}
      </EntryForm>
    </main>
  );
}
