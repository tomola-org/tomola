import type { LlmEnv } from "./llm/types";

export const draftTranslationPreviewEnabled = (env: LlmEnv = process.env) => env.DRAFT_TRANSLATION_PREVIEW === "1";

export function validateDraftTranslationPreview(env: LlmEnv = process.env) {
  if (![undefined, "", "0", "1"].includes(env.DRAFT_TRANSLATION_PREVIEW)) {
    throw new Error("DRAFT_TRANSLATION_PREVIEW must be 1, 0 or empty");
  }
}
