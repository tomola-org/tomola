import { Link } from "react-router";
import { joinNoteText } from "~/lib/join-note";
import { useOperatorSettings } from "~/lib/operator-context";
import { operatorCopy, participationCopy } from "~/lib/operator-settings";
import { getLocale } from "~/paraglide/runtime.js";
import { m } from "~/paraglide/messages.js";

// The post page takes the same text from its loader instead: a script holds each message in every language, and that page's scripts are kept small.
export function JoinNote() {
  const { text, label, href } = joinNoteText(useOperatorSettings());
  return <>{text} <a href={href} className="underline">{label}</a></>;
}

// Who can register at all (age, country of residence), with the page that has the full list.
export function JoinConditions() {
  const settings = useOperatorSettings();
  return <p>{participationCopy(settings.participation, getLocale()).eligibilitySummary} <Link to="/terms" className="underline">{operatorCopy(settings, getLocale()).termsLabel ?? m.notice_terms()}</Link></p>;
}
