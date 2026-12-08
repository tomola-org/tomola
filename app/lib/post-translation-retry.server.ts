import type { Db } from "./db/client.server";
import { HIDDEN_PRIMARY_FLAGS, NEAR_COPY_FLAGS } from "./llm/flags";
import { translate, type LlmOptions } from "./llm/index.server";
import { joinResponsePostLine, prepareResponsePostTranslation } from "./response-line.server";

export async function translateReportedField(db: Db, request: Parameters<typeof translate>[2],
  response: Awaited<ReturnType<typeof prepareResponsePostTranslation>>, options: LlmOptions) {
  const out = await translate(db, "retry", { ...request, text: response?.body ?? request.text }, options);
  return response ? { ...out, text: joinResponsePostLine(response.line, response.body ? out.text : "") } : out;
}

export function isUsableReportRetry(flags: readonly string[]) {
  return !flags.some(flag => HIDDEN_PRIMARY_FLAGS.includes(flag) || NEAR_COPY_FLAGS.includes(flag));
}

export function reportedTranslationUnchanged(previous: string, translated: string, reportedExcerpt: string) {
  const normalize = (text: string) => text.normalize("NFC").trim().replace(/\s+/g, " ");
  const before = normalize(previous), after = normalize(translated), excerpt = normalize(reportedExcerpt);
  return before === after || (excerpt !== "" && before.includes(excerpt) && after.includes(excerpt));
}
