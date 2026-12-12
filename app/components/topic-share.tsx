import { lazy, Suspense, useEffect, useId, useRef, useState } from "react";
import { buttonVariants } from "~/components/ui/button";
import type { SourceLang } from "~/lib/languages";
import { cn } from "~/lib/utils";
import { m } from "~/paraglide/messages.js";

const ShareContent = lazy(() => import("./topic-share-content"));

export function TopicShare({ topicId, readingLang, originalLang, siteOrigin, floating = false, reserveSpace = false }: { topicId: number; readingLang: SourceLang; originalLang: SourceLang; siteOrigin: string; floating?: boolean; reserveSpace?: boolean }) {
  const control = useRef<HTMLDetailsElement>(null);
  const id = useId();
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  if (!mounted && !reserveSpace) return null;
  const content = open && <Suspense fallback={null}>
    <ShareContent key={readingLang} id={id} topicId={topicId} readingLang={readingLang} originalLang={originalLang} siteOrigin={siteOrigin} control={control} floating={floating} />
  </Suspense>;
  return <>
    <details ref={control} inert={!mounted} className={mounted ? "relative" : "relative invisible"} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary aria-controls={open ? id : undefined} className={cn(buttonVariants({ variant: "outline" }), "cursor-pointer list-none [&::-webkit-details-marker]:hidden")}>{m.share_topic()}</summary>
      {floating && content}
    </details>
    {!floating && open && <div className="min-w-0 basis-full">{content}</div>}
  </>;
}
