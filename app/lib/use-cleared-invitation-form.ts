import { useEffect, useRef } from "react";

// A created invitation empties the recipient and note, so a filled form is not mistaken for an unsent one.
// The village, mail and language choices stay for the next invitation.
export function useClearedInvitationForm(created: object | null) {
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (!created) return;
    for (const name of ["email", "note"]) {
      const field = formRef.current?.elements.namedItem(name);
      if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) field.value = "";
    }
  }, [created]);
  return formRef;
}
