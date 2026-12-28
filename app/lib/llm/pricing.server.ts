import modelDefaults from "./model-defaults.json";
import { priceEnvName } from "./price-env";
import type { EngineId, LlmEnv } from "./types";

export { priceEnvName };

// Prices are integer nanodollars per input/output token.
// Equivalent to USD per million tokens multiplied by 1000 ($0.10/million = 100; $5/million = 5000).
// Cost in microdollars: ceil((input tokens × input price + output tokens × output price) / 1000). Integer arithmetic avoids floating-point error.
export type Price = { inputNano: number; outputNano: number };

const usdPerMTok = (input: number, output: number): Price => ({
  inputNano: Math.round(input * 1000),
  outputNano: Math.round(output * 1000),
});

// The table includes historical rates for past usage (e.g. gemini-3.5-flash).
// Use list prices in USD per million tokens, excluding temporary discounts.
export const PRICE_TABLE: Record<string, Price> = Object.fromEntries(
  Object.entries(modelDefaults.prices).map(([name, entry]) => [name, usdPerMTok(entry.input, entry.output)]),
);

// Estimate unlisted models lacking LLM_PRICE_<name> using the provider's highest listed prices, identified by claude-/gemini- prefix or the called engine,
// maximizing input and output separately. Unknown models are not necessarily cheaper; avoid undercounting that weakens budget protection.
// Unknown provider uses the whole table's maxima. Adding a model also updates the estimate.
export function fallbackPriceFor(model: string, provider?: string): Price {
  const named = model.startsWith("claude-") ? "claude" : model.startsWith("gemini-") ? "gemini" : undefined;
  const wanted = provider === "claude" || provider === "gemini" ? provider : named;
  const entries = Object.entries(PRICE_TABLE).filter(([name]) => wanted === undefined || name.startsWith(`${wanted}-`));
  const all = entries.length > 0 ? entries : Object.entries(PRICE_TABLE);
  return { inputNano: Math.max(...all.map(([, p]) => p.inputNano)), outputNano: Math.max(...all.map(([, p]) => p.outputNano)) };
}

export type PriceSource = "env" | "table" | "fallback";

// Environment value: `<input>,<output>` (USD/million tokens, e.g. `0.30,2.50`). Unparseable values return null.
export function parsePriceEnv(raw: string | undefined): Price | null {
  const match = /^\s*(\d+(?:\.\d+)?)\s*[,/]\s*(\d+(?:\.\d+)?)\s*$/.exec(raw ?? "");
  if (!match) return null;
  return usdPerMTok(Number(match[1]), Number(match[2]));
}

const warned = new Set<string>();

// Price precedence: LLM_PRICE_<name> override > price table (dated names like `claude-haiku-4-5-20251001` match a listed name followed by `-`) > provider maximum (fallbackPriceFor).
// Overrides support unlisted models and price revisions before table updates.
export function priceFor(model: string, env: LlmEnv = process.env, provider?: string, options: { warnInvalidOverride?: boolean } = {}): { price: Price; source: PriceSource } {
  const name = priceEnvName(model);
  const raw = env[name];
  if (raw !== undefined && raw.trim() !== "") {
    const price = parsePriceEnv(raw);
    if (price) return { price, source: "env" };
    if (options.warnInvalidOverride !== false && !warned.has(name)) {
      warned.add(name);
      console.warn(`[llm] ${name} must look like "<input>,<output>" (USD per 1M tokens); ignoring "${raw}"`);
    }
  }
  const key = Object.keys(PRICE_TABLE)
    .filter((k) => model === k || model.startsWith(`${k}-`))
    .sort((a, b) => b.length - a.length)[0];
  if (key) return { price: PRICE_TABLE[key], source: "table" };
  return { price: fallbackPriceFor(model, provider), source: "fallback" };
}

// Integer microdollar cost. Fake engines are free.
export function costMicro(
  engine: EngineId | string,
  model: string,
  inputTokens: number,
  outputTokens: number,
  env: LlmEnv = process.env,
): number {
  if (engine === "fake") return 0;
  const { price } = priceFor(model, env, engine);
  return Math.ceil((inputTokens * price.inputNano + outputTokens * price.outputNano) / 1000);
}
