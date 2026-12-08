import { languageLabel } from "~/lib/language-label";
import type { Lang } from "~/lib/languages";
import { m } from "~/paraglide/messages.js";

export function TranslationWorkingNotice({ target }: { target: Lang }) {
  return <p data-article-translation-waiting="" className="font-semibold">
    <span aria-hidden="true" className="me-2 inline-block size-2 rounded-full bg-current motion-safe:animate-pulse" />
    {m.translation_article_working({ target: languageLabel(target) })}
  </p>;
}
