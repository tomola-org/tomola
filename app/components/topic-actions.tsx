import { Link } from "react-router";
import { OpenInAi } from "~/components/open-in-ai";
import { TopicShare } from "~/components/topic-share";
import { SaveButton } from "~/components/save-button";
import type { SourceLang } from "~/lib/languages";
import { m } from "~/paraglide/messages.js";

// Going back to the form does not change which post is being answered; the other links to #reply choose it.
export const KEEP_REPLY_TARGET = { keepReplyTarget: true };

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

export function TopicActions({ topicId, saved, returnTo, canReply = false, ...openAndShare }: {
  saved: boolean | null; returnTo: string; canReply?: boolean;
} & OpenAndShareProps) {
  const save = saved !== null && <SaveButton topicId={topicId} saved={saved} returnTo={`${returnTo}#p-${topicId}`} />;
  return <div data-reading-actions="" className="flex flex-col items-start gap-3">
    <div className="flex flex-wrap items-start gap-1">
      <OpenAndShare topicId={topicId} {...openAndShare} />
    </div>
    {save}
    {canReply && <Link to={`${returnTo}#reply`} state={KEEP_REPLY_TARGET} className="ui-meta underline">{m.reply_write_title()}</Link>}
  </div>;
}
