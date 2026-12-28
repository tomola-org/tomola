// Build an environment-variable name: `gemini-2.5-flash-lite` → `LLM_PRICE_GEMINI_2_5_FLASH_LITE`.
export function priceEnvName(model: string): string {
  return `LLM_PRICE_${model.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "")}`;
}
