import { data, Form, Link, redirect } from "react-router";
import type { Route } from "./+types/mcp-entry-edit";
import { entryErrorMessage } from "~/components/entry-fields";
import { SendButton, EntryForm } from "~/components/entry-form";
import { EntryPreview } from "~/components/entry-preview";
import { PersistentDetails } from "~/components/persistent-details";
import { entryEditDiff, type EditDiffPart } from "~/lib/entry-edit-diff.server";
import { Button } from "~/components/ui/button";
import { requireMember, requireWriter } from "~/lib/auth/session.server";
import { replyLocation } from "~/lib/entries.server";
import { formString, readEntryForm } from "~/lib/entry-form.server";
import { assertSameOrigin } from "~/lib/http/csrf.server";
import { enforceMemberLimit } from "~/lib/http/limits.server";
import { languageLabel } from "~/lib/language-label";
import { MarkdownBusyError } from "~/lib/markdown-budget.server";
import { applyEntryEdit, discardEntryEdit, getEntryEditReview } from "~/lib/mcp/post-proposals.server";
import { failure, parseId, parseIdOrNull } from "~/lib/params.server";
import { editedLocation } from "~/lib/posted-ui";
import { SigningFailureResponse, withMemberWrite } from "~/lib/signing.server";
import { titleOrNull } from "~/lib/text";
import { m } from "~/paraglide/messages.js";

const privateHeaders = { "Cache-Control": "private, no-store" };
export const headers = () => privateHeaders;

export async function loader({ request, params }: Route.LoaderArgs) {
  const { user, db } = await requireMember(request);
  const review = await getEntryEditReview(db, user.id, parseId(params.id));
  if (!review) failure("not_found");
  const { proposal, current, back } = review;
  const content = current && proposal.body !== null && proposal.lang !== null ? {
    title: proposal.title, body: proposal.body, lang: proposal.lang,
  } : null;
  return data({ id: proposal.id, version: proposal.version, clientName: proposal.clientName, clientKey: proposal.clientKey,
    createdAt: proposal.createdAt.toISOString(), back,
    current: current && { id: current.id, kind: current.kind, title: current.title, lang: current.lang }, content,
    diff: current && content ? entryEditDiff(current.body, content.body) : null,
  }, { headers: privateHeaders });
}

export async function action({ request, params }: Route.ActionArgs) {
  assertSameOrigin(request);
  const { user, db } = await requireWriter(request);
  const id = parseId(params.id);
  const form = await request.formData();
  const version = parseIdOrNull(formString(form, "version"));
  if (version === null || version > 2_147_483_647) throw data("Bad request", { status: 400 });
  const refuse = (error: string, status: number, headers: HeadersInit = privateHeaders) => data({ error }, { status, headers });
  const intent = formString(form, "intent");
  if (intent === "discard") {
    const review = await getEntryEditReview(db, user.id, id);
    if (!review) failure("not_found");
    if (!await discardEntryEdit(db, user.id, id, version)) return refuse("edit_conflict", 409);
    throw redirect(review.back);
  }
  if (intent !== "apply") throw data("Bad request", { status: 400 });
  const entryId = parseIdOrNull(formString(form, "entryId"));
  const kind = formString(form, "entryKind");
  if (entryId === null || (kind !== "topic" && kind !== "reply")) throw data("Bad request", { status: 400 });
  const { title, body, lang } = readEntryForm(form);
  await enforceMemberLimit(db, "edit", user.id);
  try {
    const result = await withMemberWrite(db, user.id, request, form, tx => applyEntryEdit(tx, user.id, id, { version, entryId, kind, title: titleOrNull(title), body, lang }));
    if (result.ok) {
      const path = result.kind === "topic" ? `/t/${result.id}` : await replyLocation(db, result.threadId, result.id);
      throw redirect(editedLocation(path, result.id));
    }
    if (result.error === "not_found" || result.error === "forbidden") failure("not_found");
    return refuse(result.error, result.error === "edit_conflict" || result.error === "locked" ? 409 : 400);
  } catch (error) {
    if (error instanceof SigningFailureResponse) return refuse(error.code, error.status);
    if (error instanceof MarkdownBusyError) return refuse("busy", 503, { ...privateHeaders, "Retry-After": "1" });
    throw error;
  }
}

export function meta({}: Route.MetaArgs) {
  return [{ title: m.mcp_entry_edit_review() }];
}

export const handle = { writing: true };

// Whitespace-only changes would otherwise have no visible mark.
function markedText(text: string) {
  return /^\s+$/u.test(text) ? text.replace(/\r/g, "␍").replace(/\n/g, "↵\n").replace(/\t/g, "⇥").replace(/ /g, "·") : text;
}

// Preserve line breaks, tabs and joiners inside emoji sequences. Ordinary Unicode
// spaces need labels only when the change has no visible text.
const invisibleControls = /((?![ \r\n\t])[\p{Cf}\p{Cc}\p{White_Space}](?<!\p{Extended_Pictographic}[\p{Grapheme_Extend}\p{Emoji_Modifier}]*\u200d(?=\p{Extended_Pictographic})))/gu;

function markedChange(text: string) {
  const parts = text.split(invisibleControls);
  const whitespaceOnly = parts.every((part, i) => i % 2 === 1 || /^\s*$/u.test(part));
  return parts.map((part, i) => i % 2 === 1 && (whitespaceOnly || /[\p{Cf}\p{Cc}\u2028\u2029]/u.test(part))
    ? <span key={i} dir="ltr" className="rounded border px-0.5 font-mono">{`U+${part.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`}</span>
    : whitespaceOnly ? markedText(part) : part);
}

function DiffPart({ part }: { part: EditDiffPart }) {
  if (part.kind === "same") return <>{part.text}</>;
  if (part.kind === "collapsed") return <PersistentDetails className="my-2 rounded border p-2">
    <summary className="ui-meta text-muted-foreground">{m.mcp_entry_edit_unchanged({ count: part.count })}</summary>
    <div dir="auto" className="whitespace-pre-wrap break-words">{part.text}</div>
  </PersistentDetails>;
  return part.kind === "removed"
    ? <del className="bg-muted text-destructive line-through [unicode-bidi:isolate]"><span className="sr-only">{m.history_removed()}: </span>{markedChange(part.text)}</del>
    : <ins className="bg-success-soft text-success-foreground underline [unicode-bidi:isolate]"><span className="sr-only">{m.history_added()}: </span>{markedChange(part.text)}</ins>;
}

export default function EntryEditReview({ loaderData, actionData }: Route.ComponentProps) {
  const { id, version, current, content, diff, back, clientName, clientKey, createdAt } = loaderData;
  const conflict = !current || actionData?.error === "edit_conflict" || actionData?.error === "locked";
  return <main className="space-y-4">
    <div className="sticky top-0 z-10 mb-6">
      <aside className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded border border-notice-border bg-notice-soft p-3 text-notice-foreground" aria-label={m.mcp_entry_edit_review()}>
        <h1 className="font-semibold">{m.mcp_entry_edit_review()}</h1>
        <div className="flex flex-wrap items-center gap-2">
          {!conflict && current && content && <EntryForm method="post">
            <input type="hidden" name="version" value={version} />
            <input type="hidden" name="entryId" value={current.id} />
            <input type="hidden" name="entryKind" value={current.kind} />
            {content.title !== null && <input type="hidden" name="title" value={content.title} />}
            <input type="hidden" name="body" value={content.body} />
            <input type="hidden" name="lang" value={content.lang} />
            <SendButton intent="apply">{m.mcp_entry_apply()}</SendButton>
          </EntryForm>}
          <Form method="post">
            <input type="hidden" name="version" value={version} />
            <Button type="submit" name="intent" value="discard" variant="outline">{m.mcp_entry_edit_discard()}</Button>
          </Form>
          <Link to={back} className="ui-meta underline">{m.cancel()}</Link>
        </div>
      </aside>
    </div>
    {conflict ? <p role="alert" className="text-destructive">{m.mcp_entry_proposal_conflict()}</p>
      : actionData?.error && <p role="alert" className="text-destructive">{entryErrorMessage(actionData.error, current.kind)}</p>}
    <p className="ui-meta text-muted-foreground">{m.signing_last_ai({ name: clientName, id: clientKey, at: createdAt })}</p>
    {current && content && diff && <>
      <section className="space-y-3 rounded border p-3">
        <h2 className="font-semibold">{m.signing_edit_changes()}</h2>
        <p className="ui-meta"><ins className="bg-success-soft text-success-foreground underline [unicode-bidi:isolate]">{m.history_added()}</ins> · <del className="bg-muted text-destructive line-through [unicode-bidi:isolate]">{m.history_removed()}</del></p>
        {current.title !== content.title ? <div dir="auto" className="whitespace-pre-wrap break-words">
          <p className="ui-meta text-muted-foreground">{m.report_field_title()}</p>
          <DiffPart part={{ kind: "removed", text: current.title ?? m.draft_untitled() }} />{" → "}<DiffPart part={{ kind: "added", text: content.title ?? m.draft_untitled() }} />
        </div> : content.title && <h3 dir="auto" className="font-semibold break-words">{content.title}</h3>}
        <p className="ui-meta text-muted-foreground">{current.lang === content.lang ? m.original_lang({ lang: languageLabel(content.lang) })
          : m.mcp_entry_edit_language({ before: languageLabel(current.lang), after: languageLabel(content.lang) })}</p>
        <p className="ui-meta text-muted-foreground">{m.field_body()}</p>
        {!diff.parts.some(part => part.kind === "added" || part.kind === "removed") ? <p>{m.signing_unchanged()}</p> : <div dir="auto" className="whitespace-pre-wrap break-words">
          {diff.parts.map((part, i) => <DiffPart key={i} part={part} />)}
        </div>}
      </section>
      <EntryPreview key={`${id}:${version}`} kind={current.kind} fixedLang={content.lang} fixedBody={content.body} />
      <PersistentDetails className="rounded border p-3">
        <summary>{m.mcp_entry_edit_full()}</summary>
        <pre dir="auto" className="whitespace-pre-wrap break-words">{content.body}</pre>
      </PersistentDetails>
    </>}
  </main>;
}
