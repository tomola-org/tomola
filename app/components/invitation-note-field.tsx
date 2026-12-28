import { Field, FieldLabel } from "~/components/ui/field";
import { Input } from "~/components/ui/input";
import { m } from "~/paraglide/messages.js";

export function InvitationNoteField({ invalid }: { invalid: boolean }) {
  return <Field className="min-w-0 w-auto"><FieldLabel className="block">
    {m.invites_note()}
    <Input name="note" type="text" className="block w-full" aria-invalid={invalid || undefined} aria-describedby={invalid ? "note-error" : undefined} />
  </FieldLabel></Field>;
}
