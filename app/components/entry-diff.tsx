import { PersistentDetails } from "~/components/persistent-details";
import type { EditDiffPart } from "~/lib/entry-edit-diff.server";
import { m } from "~/paraglide/messages.js";

// What an edit changed: the same marks on the history page and where a member confirms an edit prepared by a connected AI.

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

export function DiffLegend() {
  return <p className="ui-meta"><ins className="bg-success-soft text-success-foreground underline [unicode-bidi:isolate]">{m.history_added()}</ins> · <del className="bg-muted text-destructive line-through [unicode-bidi:isolate]">{m.history_removed()}</del></p>;
}

export function TitleChange({ before, after }: { before: string | null; after: string | null }) {
  return <div dir="auto" className="whitespace-pre-wrap break-words">
    <p className="ui-meta text-muted-foreground">{m.report_field_title()}</p>
    <DiffPart part={{ kind: "removed", text: before ?? m.draft_untitled() }} />{" → "}<DiffPart part={{ kind: "added", text: after ?? m.draft_untitled() }} />
  </div>;
}

export function BodyChange({ parts }: { parts: EditDiffPart[] }) {
  return <>
    <p className="ui-meta text-muted-foreground">{m.field_body()}</p>
    {!parts.some(part => part.kind === "added" || part.kind === "removed") ? <p>{m.signing_unchanged()}</p> : <div dir="auto" className="whitespace-pre-wrap break-words">
      {parts.map((part, i) => <DiffPart key={i} part={part} />)}
    </div>}
  </>;
}
