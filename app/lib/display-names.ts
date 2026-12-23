import { LATIN_SCRIPT_LANGS } from "./languages";

export type DisplayNames = { displayName: string | null; displayNameLatin: string | null };
type NameSource = Partial<DisplayNames> & { homeArea?: string | null };
export type DisplayNamePresentation = { name: string | null; latin: string | null };

const hanLanguages: readonly string[] = ["ja", "zh-Hans", "zh-Hant"];
// Letters shared by scripts, such as the okina in Hawaiian names, do not make a name non-Latin.
const hasNonLatinLetter = (name: string) => /(?![\p{Script=Latin}\p{Script=Common}])\p{L}/u.test(name);
const isHanName = (name: string) => /\p{Script=Han}/u.test(name) && /^[\p{Script=Han}\s·・]+$/u.test(name);
export const isLatinSpelling = (name: string) => /^(?:\p{Script=Latin}\p{M}*|[ .\-\u2010\u2011'\u2019\u02bb\u02bc\u00b7])+$/u.test(name);

// Form keys identify positions. The stored Latin form always goes in displayNameLatin.
export function displayNamesFromFields(homeArea: string, fields: DisplayNames): DisplayNames {
  const { displayName, displayNameLatin } = fields;
  if (LATIN_SCRIPT_LANGS.includes(homeArea) && displayNameLatin && hasNonLatinLetter(displayNameLatin)
    && (!displayName || !hasNonLatinLetter(displayName))) {
    return { displayName: displayNameLatin, displayNameLatin: displayName };
  }
  return fields;
}

export function displayNameInputs(homeArea: string, names: DisplayNames): DisplayNames {
  const { displayName, displayNameLatin } = names;
  if (!LATIN_SCRIPT_LANGS.includes(homeArea)) return names;
  if (displayName && hasNonLatinLetter(displayName) && (!displayNameLatin || isLatinSpelling(displayNameLatin))) {
    return { displayName: displayNameLatin, displayNameLatin: displayName };
  }
  if (!displayName || displayName === displayNameLatin) return { displayName: displayNameLatin, displayNameLatin: null };
  return names;
}

function matchesScreen(name: string, locale: string): boolean {
  if (hanLanguages.includes(locale) && isHanName(name)) return true;
  if (locale === "ja") return /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(name);
  if (locale === "ko") return /\p{Script=Hangul}/u.test(name);
  if (locale === "th") return /\p{Script=Thai}/u.test(name);
  return false;
}

export function displayNamePresentation(names: NameSource | undefined, locale: string): DisplayNamePresentation {
  const native = names?.displayName || null, latin = names?.displayNameLatin || null;
  if (native && latin && native !== latin && LATIN_SCRIPT_LANGS.includes(names?.homeArea ?? "") && hasNonLatinLetter(native)) {
    return matchesScreen(native, locale) ? { name: native, latin } : { name: latin, latin: null };
  }
  if (locale === names?.homeArea) return { name: native ?? latin, latin: null };
  if (hanLanguages.includes(locale) && hanLanguages.includes(names?.homeArea ?? "") && native && isHanName(native)) {
    return { name: native, latin: latin !== native ? latin : null };
  }
  return { name: latin ?? native, latin: null };
}

export function singleDisplayNameField(names: NameSource): boolean {
  return LATIN_SCRIPT_LANGS.includes(names.homeArea ?? "")
    && !(names.displayName && names.displayNameLatin && names.displayName !== names.displayNameLatin);
}
