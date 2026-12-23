import { useState } from "react";
import { Field, FieldLabel } from "~/components/ui/field";
import { Input } from "~/components/ui/input";
import { displayNamePresentation, singleDisplayNameField, type DisplayNames, type DisplayNamePresentation } from "~/lib/display-names";
import { isLang, type Area } from "~/lib/languages";
import { languageLabel } from "~/lib/language-label";
import { m } from "~/paraglide/messages.js";

type DisplayNameFieldsProps = {
  homeArea: Area;
  describedBy?: string;
  invalid?: boolean;
} & (
  | { initial: DisplayNames; draft?: never }
  | { initial?: never; draft: { names: DisplayNames; onChange: (names: DisplayNames) => void } }
);

export function DisplayNameFields({ homeArea, initial, draft, describedBy, invalid }: DisplayNameFieldsProps) {
  const single = singleDisplayNameField({ ...initial, homeArea });
  const [localNames, setLocalNames] = useState<DisplayNames>(() => ({
    displayName: initial?.displayName ?? (single ? initial?.displayNameLatin ?? null : null),
    displayNameLatin: single ? null : initial?.displayNameLatin ?? null,
  }));
  const [expanded, setExpanded] = useState(false);
  const { displayName, displayNameLatin } = draft?.names ?? localNames;
  const native = displayName ?? "";
  const latin = displayNameLatin ?? "";
  const setNames = draft?.onChange ?? setLocalNames;
  const names = { displayName: native.trim().normalize("NFC"), displayNameLatin: latin.trim().normalize("NFC"), homeArea };
  const rows: (DisplayNamePresentation & { screens: string[] })[] = [];
  const add = (value: DisplayNamePresentation, screen: string) => {
    const row = rows.find(row => row.name === value.name && row.latin === value.latin);
    if (row) row.screens.push(screen);
    else rows.push({ ...value, screens: [screen] });
  };
  const showPreview = !single || !!names.displayNameLatin;
  if (showPreview && (names.displayName || names.displayNameLatin)) {
    if (isLang(homeArea)) add(displayNamePresentation(names, homeArea), languageLabel(homeArea));
    const other = displayNamePresentation(names, "");
    for (const locale of ["ja", "zh-Hans", "zh-Hant"] as const) {
      if (locale === homeArea) continue;
      const value = displayNamePresentation(names, locale);
      if (value.name !== other.name || value.latin !== other.latin) add(value, languageLabel(locale));
    }
    add(other, m.display_name_preview_other());
  }
  const latinField = <Field>
    <FieldLabel htmlFor="display-name-latin">{m.display_name_romanized_label()}</FieldLabel>
    <Input id="display-name-latin" name="displayNameLatin" dir="ltr" value={latin} aria-describedby={describedBy} aria-invalid={invalid || undefined} onChange={event => setNames({ displayName, displayNameLatin: event.target.value })} />
  </Field>;
  return <>
    <Field>
      <FieldLabel htmlFor="display-name">{!single && isLang(homeArea) ? m.display_name_language_label({ language: languageLabel(homeArea) }) : m.display_name_label()}</FieldLabel>
      <Input id="display-name" name="displayName" dir="auto" value={native} aria-describedby={describedBy} aria-invalid={invalid || undefined} onChange={event => setNames({ displayName: event.target.value, displayNameLatin })} />
    </Field>
    {single ? <details open={expanded || !!latin} onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary className="cursor-pointer ui-help underline">{m.display_name_add_spelling()}</summary>
      <div className="mt-2">{latinField}</div>
    </details> : latinField}
    <div className="ui-help text-muted-foreground space-y-1" data-display-name-preview="">
      {rows.map((row, index) => <p key={index}>{m.display_name_preview_screens({ languages: row.screens.join(" / ") })}{" "}<bdi>{row.name}</bdi>{row.latin && <> <bdi dir="ltr">{row.latin}</bdi></>}</p>)}
      {!single && names.displayName && !names.displayNameLatin && <p>{m.display_name_other_unchanged()}</p>}
    </div>
  </>;
}
