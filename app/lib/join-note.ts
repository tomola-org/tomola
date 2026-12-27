import type { PublicOperatorSettings } from "~/lib/operator-settings";
import { m } from "~/paraglide/messages.js";

// For a reader without an account: writing is by invitation, and this is where to write to.
// The operator reads the mail and decides, so nothing here promises an invitation.
export function joinNoteText({ contactEmail, participation }: Pick<PublicOperatorSettings, "contactEmail" | "participation">) {
  const query = new URLSearchParams({ subject: m.join_mail_subject(), body: m.join_mail_body() }).toString().replaceAll("+", "%20");
  return {
    text: participation.requireTrialConsent ? m.join_note_trial() : m.join_note(),
    label: m.languages_request_email(),
    href: `mailto:${contactEmail}?${query}`,
  };
}
