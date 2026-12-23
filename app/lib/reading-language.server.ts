import type { Db } from "./db/client.server";
import type { Profile } from "./profiles.server";
import { displayLangFor, screenReadLangsFor } from "./display-lang.server";
import { loadPickedTranslations, type DisplayInput } from "./entry-display.server";
import { decideShown, threadVersionChoices, wantsTranslation } from "./display";
import type { ReadingDisplay } from "./reading-mark.server";

// Apply the screen's rules to the current source and available translations.
export async function resolveBrowserReading(db: Db, topic: DisplayInput, request: Request, profile?: Profile | null,
  reported?: "original" | "translation"): Promise<ReadingDisplay> {
  if (reported === "original") return { sourceLang: topic.lang, readLang: topic.lang, isTranslated: false };
  const lang = displayLangFor(request, profile);
  const picked = (await loadPickedTranslations(db, [topic], lang, ["body"])).get(topic.id);
  const choices = threadVersionChoices(new URL(request.url).searchParams, [topic]);
  const force = reported === "translation" ? "translation" :
    choices.forceOriginal.has(topic.id) ? "original" : choices.forceOlder.has(topic.id) ? "older" : choices.forceTranslation.has(topic.id) ? "translation" : null;
  const shown = decideShown({
    wants: wantsTranslation(topic.lang, screenReadLangsFor(request, profile), lang),
    hasTranslation: !!picked?.body, hasOlder: !!picked?.body && !!picked.bodyOlder, force,
  });
  return { sourceLang: topic.lang, readLang: shown === "original" ? topic.lang : lang, isTranslated: shown !== "original" };
}
