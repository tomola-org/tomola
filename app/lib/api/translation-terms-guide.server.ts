import { draftTranslationPreviewEnabled } from "../draft-translation-config.server";

export function translationTermsGuide(): string {
  const declaration = "Set a term's translation in the original text with a language-labelled declaration, such as fern (French: fougère).";
  return draftTranslationPreviewEnabled()
    ? `${declaration} Before publishing a topic, the member can check its translation and set terms on the browser preview page.`
    : declaration;
}
