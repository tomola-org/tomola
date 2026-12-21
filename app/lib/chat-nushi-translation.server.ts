import type { Db } from "./db/client.server";
import type { chatMessages } from "./db/schema";
import type { Lang } from "./languages";
import { resolveEngines } from "./llm/config.server";
import { nushiReadingTranslator } from "./short-field-translation.server";
import { CHAT_NUSHI_PROMPT_VERSION } from "./chat-nushi-config.server";
import { m } from "~/paraglide/messages.js";

// Only the generated readings are translated. Quotations, attribution, dates,
// scope and destinations remain byte-for-byte from the checked chat answer.
export async function translateChatNushi(db: Db, message: typeof chatMessages.$inferSelect, language: Lang, options: { clock: () => Date; signal?: AbortSignal }) {
  const shape = message.nushiShape;
  if (!shape) throw new Error("Missing village chat AI answer structure");
  if (shape.status === "not_confirmed") {
    // Older answers predate the saved flag; inspect their original-language copy.
    const clarificationNeeded = typeof shape.clarificationNeeded === "boolean" ? shape.clarificationNeeded
      : message.body.includes(m.chat_nushi_clarify({}, { locale: message.lang as Lang }));
    const askPerson = typeof shape.askPerson === "boolean" ? shape.askPerson
      : message.body.includes(m.nushi_ask_person({}, { locale: message.lang as Lang }));
    return { text: [m.nushi_not_found({}, { locale: language }), ...(askPerson ? [m.nushi_ask_person({}, { locale: language })] : []), ...(clarificationNeeded ? [m.chat_nushi_clarify({}, { locale: language })] : [])].join(" "), flags: [], model: "site-copy", promptVersion: CHAT_NUSHI_PROMPT_VERSION };
  }
  const engine = resolveEngines().primary;
  if (!engine) throw new Error("Village chat AI translation is unavailable");
  const translateReading = nushiReadingTranslator(db, engine, options, () => true);
  let text = message.body;
  for (let index = shape.ranges.length - 1; index >= 0; index--) {
    const [from, to] = shape.ranges[index];
    const view = index === shape.viewIndex;
    const reading = await translateReading({ text: message.body.slice(from, to), from: message.lang as Lang, to: language, nushiReading: view ? "view" : "source" });
    if (!reading?.trim()) throw new Error("Village chat AI translation failed verification");
    // The server-generated label precedes the view range, outside the model input.
    const cut = text.lastIndexOf("\n\n", from);
    const prefix = view ? text.slice(0, cut < 0 ? 0 : cut + 2) + `[${m.nushi_view_label({}, { locale: language })}] ` : text.slice(0, from);
    text = prefix + reading.trim().replace(/\r?\n(?:\r?\n)+/g, "\n") + text.slice(to);
  }
  return { text, flags: [], model: engine.model, promptVersion: CHAT_NUSHI_PROMPT_VERSION };
}
