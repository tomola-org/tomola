import { useContext, useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type RefObject, type ReactNode } from "react";
import { Link, UNSAFE_DataRouterContext, useLocation, useNavigate } from "react-router";
import { ReadingActionMenu } from "~/components/reading-action-menu";
import { pathWithoutNoticeParams } from "~/lib/notice-params";
import type { ReadingInfo } from "~/lib/reading";
import { m } from "~/paraglide/messages.js";

export function ReadingToc({ title, headings, lang, bodyRef, actions, replyCount = 0, versionSwitch }: {
  title: { text: string; lang: string }; headings: ReadingInfo["headings"]; lang: string; bodyRef: RefObject<HTMLDivElement | null>;
  actions?: ReactNode; replyCount?: number; versionSwitch?: ReactNode;
}) {
  const sidebar = useRef<HTMLDivElement>(null);
  const folded = useRef<HTMLDetailsElement>(null);
  const { pathname, search, hash, key } = useLocation();
  const navigate = useNavigate();
  const router = useContext(UNSAFE_DataRouterContext)?.router;
  const start = pathWithoutNoticeParams(pathname, search);
  // The heading being read, "" for the part above the first heading, or null while the side column is not shown.
  const [current, setCurrent] = useState<string | null>(null);
  useEffect(() => {
    if (headings.length < 3 || !bodyRef.current) return;
    const elements = headings.map(heading => document.getElementById(heading.id));
    let timer: ReturnType<typeof setTimeout> | undefined;
    function update() {
      timer = undefined;
      // Match the existing anchor landing position, including a small rounding tolerance.
      const first = elements.find(element => element !== null);
      const edge = first ? parseFloat(getComputedStyle(first).scrollMarginTop) || 0 : 0;
      let active = "";
      for (const element of elements) {
        if (element && element.getBoundingClientRect().top <= edge + 1) active = element.id;
      }
      // A fragment can land below the top edge when the page cannot scroll any farther.
      // Honor that visible destination without moving the page beyond its natural limit.
      if (scrollY + innerHeight >= document.documentElement.scrollHeight - 1) {
        const destination = elements.find(element => element && `#${element.id}` === hash);
        const top = destination?.getBoundingClientRect().top ?? -Infinity;
        if (destination && top > edge + 1 && top < innerHeight) active = destination.id;
      }
      setCurrent(sidebar.current?.getClientRects().length ? active : null);
    }
    function schedule() {
      timer ??= setTimeout(update, 100);
    }
    update();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    const resize = new ResizeObserver(schedule);
    resize.observe(bodyRef.current);
    return () => {
      clearTimeout(timer);
      resize.disconnect();
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, [headings, bodyRef, hash]);
  useEffect(() => {
    function reveal() {
      const panel = sidebar.current?.querySelector("nav");
      if (!panel?.getClientRects().length) return;
      if (current === "") panel.scrollTop = 0;
      const link = panel.querySelector('[aria-current="location"]');
      if (!link) return;
      const bounds = panel.getBoundingClientRect();
      const target = link.getBoundingClientRect();
      // Scroll only the contents panel; scrollIntoView would also move the article.
      if (target.top < bounds.top) panel.scrollTop += target.top - bounds.top;
      else if (target.bottom > bounds.bottom) panel.scrollTop += target.bottom - bounds.bottom;
    }
    reveal();
    window.addEventListener("resize", reveal);
    return () => window.removeEventListener("resize", reveal);
  }, [current, headings]);
  const hasHeadings = headings.length >= 3;
  useLayoutEffect(() => {
    // Open even on a second visit to the same fragment after a manual close.
    // Restore the previous layout before the history entry's scroll is restored.
    const toc = folded.current;
    if (hash !== "#reading-toc" || !toc) return;
    const wasOpen = toc.open;
    toc.open = true;
    return () => { toc.open = wasOpen; };
  }, [hash, key, hasHeadings]);
  if (!hasHeadings && !actions) return null;
  function toStart(event: MouseEvent) {
    if (!router || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const { navigation, revalidation, fetchers } = router.state;
    // Do not cut off a reply being sent: the page would keep its text as if it had not been posted.
    if (navigation.formAction) {
      event.preventDefault();
      scrollTo(0, 0);
    } else if (navigation.state !== "idle" || revalidation !== "idle" || [...fetchers.values()].some(fetcher => fetcher.state !== "idle")) {
      // Moving discards a read under way, and its result would never appear. Move first and then read again, so that the move alone changes nothing on the page.
      event.preventDefault();
      void Promise.resolve(navigate(start, { replace: !hash, defaultShouldRevalidate: false })).then(() => router.revalidate());
    }
  }
  // The way back to the start, and to the address without a section. The page is not read again.
  const startLink = (fixed = false) => (
    <Link to={start} defaultShouldRevalidate={false} onClick={toStart} dir="auto" lang={title.lang} aria-current={fixed && current === "" ? "location" : undefined} className={fixed ? "reading-toc-link" : "underline [overflow-wrap:anywhere]"}>{title.text}</Link>
  );
  const links = (fixed = false) => (
    <ol dir="auto" lang={lang} className="space-y-2">
      {!fixed && <li>{startLink()}</li>}
      {headings.map(heading => (
        <li key={heading.id} className={heading.depth === 3 ? "reading-toc-sub ps-5" : undefined}>
          <a href={`#${heading.id}`} aria-current={fixed && heading.id === current ? "location" : undefined} className={fixed ? "reading-toc-link" : "underline [overflow-wrap:anywhere]"}>{heading.text}</a>
        </li>
      ))}
    </ol>
  );
  return (
    <>
      {hasHeadings && <nav aria-label={m.reading_toc()} className="reading-toc ui-help text-muted-foreground">
        <details ref={folded} id="reading-toc" className="reading-toc-folded">
          <summary className="cursor-pointer">{m.reading_toc()}</summary>
          <div className="mt-3">{links()}</div>
        </details>
      </nav>}
      <div className="reading-toc-track">
        <div ref={sidebar} className="reading-toc-sidebar ui-help text-muted-foreground">
          {/* Above the list and outside its scrolling, so that the title stays in view however long the list is. */}
          {hasHeadings && <p className="mb-3">{startLink(true)}</p>}
          {hasHeadings && <nav aria-label={m.reading_toc()}>
            <p className="mb-3 font-semibold">{m.reading_toc()}</p>
            {links(true)}
          </nav>}
          {actions && <div className={hasHeadings ? "mt-4 border-t pt-4" : undefined}>{actions}{versionSwitch}</div>}
        </div>
      </div>
      {actions && <ReadingActionMenu>
        {actions}
        {versionSwitch}
        {hasHeadings && <Link to={`${start}#reading-toc`} defaultShouldRevalidate={false} className="mt-3 block ui-meta underline">{m.reading_toc()}</Link>}
        {replyCount > 0 && <Link to={`${start}#replies`} defaultShouldRevalidate={false} className="mt-3 block ui-meta underline">{m.home_replies({ count: replyCount })}</Link>}
      </ReadingActionMenu>}
    </>
  );
}
