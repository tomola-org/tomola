import { Link } from "react-router";
import { OpenInAi } from "~/components/open-in-ai";
import { TopicShare } from "~/components/topic-share";
import { SaveButton } from "~/components/save-button";
import type { SourceLang } from "~/lib/languages";
import { m } from "~/paraglide/messages.js";

type OpenAndShareProps = { topicId: number; originalLang: SourceLang; readingLang: SourceLang; siteOrigin: string; mdUrl: string; mdPath: string; reader: boolean };

function OpenAndShare({ topicId, originalLang, readingLang, siteOrigin, mdUrl, mdPath, reader, inline = false }: OpenAndShareProps & { inline?: boolean }) {
  return <>
    <OpenInAi mdUrl={mdUrl} mdPath={mdPath} reader={reader} sourceLang={originalLang} readingLang={readingLang} showNoScript={!inline} reserveSpace={inline} />
    <TopicShare topicId={topicId} readingLang={readingLang} originalLang={originalLang} siteOrigin={siteOrigin} floating={!inline} reserveSpace={inline} />
  </>;
}

export function InlineTopicActions(props: OpenAndShareProps) {
  return <div className="reading-inline-actions flex min-w-0 flex-wrap items-start gap-1" role="group" aria-label={m.reading_actions_label()}>
    <OpenAndShare {...props} inline />
  </div>;
}

export function TopicActions({ topicId, saved, returnTo, canReply = false, details, ...openAndShare }: {
  saved: boolean | null; returnTo: string; canReply?: boolean;
  details?: { available: boolean; allOpen: boolean; toggle: () => void };
} & OpenAndShareProps) {
  const save = saved !== null && <SaveButton topicId={topicId} saved={saved} returnTo={`${returnTo}#p-${topicId}`} />;
  return <div data-reading-actions="" className="flex flex-col items-start gap-3">
    <div className="flex flex-wrap items-start gap-1">
      <OpenAndShare topicId={topicId} {...openAndShare} />
    </div>
    {save}
    {details?.available && <button type="button" className="ui-meta underline" onClick={details.toggle}>{details.allOpen ? m.details_close_all() : m.details_open_all()}</button>}
    {canReply && <Link to={`${returnTo}#reply`} className="ui-meta underline">{m.reply_write_title()}</Link>}
  </div>;
}
