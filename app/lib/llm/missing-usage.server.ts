// One marker per engine attempt. Never include the exception, prompt, member or job.
export const MISSING_USAGE_PREFIX = "[llm] missing-usage ";

export function logMissingUsage(id: number, { engine, model, now }: { engine: string; model: string; now: Date }): void {
  if (engine !== "gemini" && engine !== "claude") return;
  console.warn(MISSING_USAGE_PREFIX + JSON.stringify({ id, engine, model, month: now.toISOString().slice(0, 7) }));
}
