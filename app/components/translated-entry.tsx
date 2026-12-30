import { toggleFigure } from "~/lib/figure";
import { Badge } from "~/components/ui/badge";
import { PendingText } from "~/components/pending-text";
import { buttonVariants } from "~/components/ui/button";
import { Fragment, lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useLocation } from "react-router";
import { TranslationLabel, translationFromText } from "~/components/translation-label";
import { ReadingLangMenu } from "~/components/reading-lang-menu";
import type { ReadingLanguageChoice } from "~/lib/reading-lang";
import { ReadingToc } from "~/components/reading-toc";
import { toggleSearch, type Shown } from "~/lib/display";
import type { EntryDisplay } from "~/lib/entry-display.server";
import { LANG_LABELS, type Lang, type SourceLang } from "~/lib/languages";
import type { ReadingInfo, ReadingVersions } from "~/lib/reading";
import { languageLabel } from "~/lib/language-label";
import { m } from "~/paraglide/messages.js";
import { useDetailsNavigation } from "~/lib/details-navigation";

const BodyTranslationWait = lazy(() => import("~/components/body-translation-wait"));

// Measure once on each side of a switch. Lines reflow across languages, so
// retain the fraction read between matching headings, not the page offset.
function sectionPosition(body: HTMLElement, from: ReadingInfo, to: ReadingInfo) {
  if (!from.headings.length || from.headings.length !== to.headings.length) return;
  const bottom = body.getBoundingClientRect().bottom;
  if (bottom <= 0) return;
  let end = bottom;
  for (let i = from.headings.length - 1; i >= 0; i--) {
    const { id } = from.headings[i];
    const heading = document.getElementById(id);
    if (!heading || !body.contains(heading) || to.headings[i].id !== id) return;
    const top = heading.getBoundingClientRect().top;
    const edge = parseFloat(getComputedStyle(heading).scrollMarginTop) || 0;
    if (top <= edge + 1) {
      if (end <= edge) return;
      return { id, next: from.headings[i + 1]?.id, edge, fraction: Math.max(0, edge - top) / (end - top) };
    }
    end = top;
  }
}

// The active rendition drives both reporting and the stance form. Never submit
// the default translation's version for an older human translation.
function olderTranslation(tr: NonNullable<EntryDisplay["translation"]>) {
  return { ...tr, stale: true, versions: undefined };
}
export function initialReportedTranslation(display: EntryDisplay): EntryDisplay["translation"] {
  const tr = display.translation;
  if (display.shown === "translation" && tr !== null) return tr;
  if (display.shown === "older" && tr?.older?.html != null) return olderTranslation(tr);
  return null;
}

// Hold original and current translation HTML for instant toggling; older versions navigate to load their HTML.
// Without JavaScript, switch links navigate to ?orig=<id> (original), ?tr=<id> (translation), or ?old=<id> (a human translation based on an older source version),
// producing the same result.
// Set title/body lang attributes to the displayed text's language: the original language for the original, or the translation language.
// A topic without a title (a short remark): the heading (h1) is the one line at the start of the body (headline, of the version shown). The heading element is there for screen readers and the structure of the page.
export function TranslatedEntry({
  id,
  kind,
  lang,
  langCode,
  title,
  headline,
  html,
  display,
  meta,
  footer,
  showHeading = true,
  reading,
  toolsBefore,
  standaloneVersionLinks,
  toolsAfter,
  readingActions,
  readingLanguage,
  longTranslation = false,
  quotable = false,
  onReportedChange,
  readingMark,
  quoteHandle,
  initializedDetails,
  motionHistory,
}: {
  id: number;
  kind: "topic" | "reply";
  lang: SourceLang;
  langCode?: string | null;
  // The title of the original (topics only). null for a topic means a topic without a title.
  title: string | null;
  // For a topic without a title: the one line at the start of the body of the original (headlineFromBody).
  headline?: string;
  // HTML of the original body.
  html: string;
  display: EntryDisplay;
  // Content between the title and body, such as the author line. A function gets the reading info and, for a reply, the one-line translation status and switch (null when the reply has none), so that
  // the reply can draw it alongside the author and time. A reading header receives its translation switches and notes in the same slot, and its language menu separately.
  // `view` (the reading layout only) says what the reader is reading, in one phrase for the byline: the language of the original, or "AI-translated from English (Gemini)", with the model for a tooltip.
  meta: ReactNode | ((info: ReadingInfo | null, controls: ReactNode, view: { text: string; title?: string; lang: SourceLang; aiUse?: boolean }, languageMenu: ReactNode) => ReactNode);
  // Content below the body, such as a mistranslation report while a translation is shown; receives whether a translation is being displayed.
  footer?: (shownTranslation: EntryDisplay["translation"]) => ReactNode;
  showHeading?: boolean;
  // Only the topic page opts into the reading layout; introductions and replies retain their layout.
  reading?: ReadingVersions;
  readingLanguage?: { choice: ReadingLanguageChoice; translating?: ReadonlySet<Lang> };
  longTranslation?: boolean;
  toolsBefore?: ReactNode;
  standaloneVersionLinks?: boolean;
  toolsAfter?: ReactNode;
  readingActions?: (lang: SourceLang) => { actions: ReactNode; replyCount: number };
  quotable?: boolean;
  // Tells the page which translation is shown now (the one a report of a wrong translation is about), for a control that the page draws outside this component. Called after every change of the version shown.
  readingMark?: string | null;
  onReportedChange?: (translation: EntryDisplay["translation"]) => void;
  // The author's handle, carried with the quotable body so that a quotation can say where it comes from.
  quoteHandle?: string;
  // The page retains initial navigation across translation-driven remounts.
  initializedDetails?: Set<number>;
  // The page retains playback history across translation-driven remounts.
  motionHistory?: Map<number, Set<string>>;
}) {
  const location = useLocation();
  const bodyRef = useRef<HTMLDivElement>(null);
  const playedMotion = useMemo(() => motionHistory ?? new Map<number, Set<string>>(), [motionHistory]);
  const [shown, setShown] = useState<Shown>(display.shown);
  const switchRef = useRef<HTMLAnchorElement>(null);
  const restoreSwitch = useRef(false);
  const toggledOriginal = useRef(false);
  useLayoutEffect(() => {
    if (restoreSwitch.current) {
      restoreSwitch.current = false;
      const languageMenu = bodyRef.current?.closest("article")?.querySelector<HTMLElement>(".reading-lang-menu summary");
      const target = reading && shown === "original" ? languageMenu : switchRef.current;
      target?.focus({ preventScroll: true });
    }
  });
  const tr = display.translation;
  const older = tr?.older ?? null;
  const showing = shown === "translation" && tr !== null ? tr : null;
  const showingOlder = shown === "older" && older?.html != null ? older : null;
  const current: Shown = showing ? "translation" : showingOlder ? "older" : "original";

  const anchor = `${kind === "topic" ? "p" : "c"}-${id}`;
  // Switches to versions that are not currently shown, limited to versions available to this viewer.
  const options: Array<{ target: Shown; label: string; title?: string }> = [];
  if (tr && current !== "translation" && (!reading || standaloneVersionLinks || current !== "original")) options.push({ target: "translation", label: m.show_translation() });
  if (current !== "original") options.push({ target: "original", label: m.show_original() });
  if (older && current !== "older" && (!reading || current !== "original")) {
    options.push({ target: "older", label: reading ? m.reading_show_older() : m.show_older_human(), title: reading ? m.show_older_human() : undefined });
  }

  const reported = useMemo(() => showing ?? (showingOlder && tr ? olderTranslation(tr) : null), [showing, showingOlder, tr]);
  const readLang = reported?.lang ?? lang;
  const { pathname, search } = location;
  const initialShown = display.shown;
  const endRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!readingMark) return;
    let active = true;
    let stop: (() => void) | undefined;
    void import("~/lib/translation-seen").then(module => {
      if (active) stop = module.markTopicRead(pathname + search, readLang, current !== "original", current === initialShown ? readingMark : undefined, endRef.current, current === "older");
    }).catch(() => {});
    return () => { active = false; stop?.(); };
  }, [readingMark, pathname, search, readLang, current, initialShown]);
  useLayoutEffect(() => { onReportedChange?.(reported); }, [reported, onReportedChange]);
  useEffect(() => {
    const ids = (showing ?? showingOlder)?.unseenIds;
    let active = true;
    if (ids?.length && /^\/t\/\d+$/.test(location.pathname)) void import("~/lib/translation-seen").then(module => { if (active) module.markTranslationSeen(ids); });
    return () => { active = false; };
  }, [showing, showingOlder, location.pathname, location.search]);
  const shownTitle = showing?.title ?? showingOlder?.title ?? null;
  const shownHeadline = showing?.headline ?? showingOlder?.headline ?? null;
  const sourceTag = display.sourceTag ?? (lang === "other" ? "" : lang);
  const bodyTag = reported?.lang ?? sourceTag;
  const heading = {
    text: title === null ? (reported ? shownHeadline : headline) || m.headline_empty() : shownTitle?.text ?? title,
    lang: title === null || shownTitle ? bodyTag : sourceTag,
  };
  const bodyHtml = showing?.html ?? showingOlder?.html ?? html;
  const quoteVersion = showingOlder || (showing?.kind === "human" && !showing.versions) ? "older" : showing?.kind === "primary" && display.needsCurrent ? "primary-older" : showing?.kind ?? "original";
  const waitingNotice = readingLanguage
    ? { source: lang, sourceCode: langCode, target: readingLanguage.choice.current, long: longTranslation }
    : undefined;
  useDetailsNavigation(bodyRef, bodyHtml, initializedDetails, id);
  useEffect(() => {
    const body = bodyRef.current;
    let figures = playedMotion.get(id);
    if (!figures) { figures = new Set<string>(); playedMotion.set(id, figures); }
    let active = true, disposeMotion: (() => void) | undefined;
    if (body?.querySelector("[data-motion-figure]")) void import("~/lib/motion").then(({ activateMotionFigures }) => { if (active && body.isConnected) disposeMotion = activateMotionFigures(body, figures); });
    body?.addEventListener("click", toggleFigure);
    return () => { active = false; disposeMotion?.(); body?.removeEventListener("click", toggleFigure); };
  }, [bodyHtml, id, playedMotion]);
  const info = reading ? (reading[current] ?? reading.original) : null;
  const section = useRef<ReturnType<typeof sectionPosition>>(undefined);
  const previousTranslation = useRef<"translation" | "older">("translation");
  useLayoutEffect(() => {
    // The other switch, above the article, can also leave an earlier translation.
    if (current !== "original") previousTranslation.current = current;
    const at = section.current;
    section.current = undefined;
    if (!at || !bodyRef.current) return;
    const top = document.getElementById(at.id)?.getBoundingClientRect().top;
    const end = (at.next ? document.getElementById(at.next) : bodyRef.current)?.getBoundingClientRect();
    if (top === undefined || !end) return;
    scrollBy(0, top + at.fraction * ((at.next ? end.top : end.bottom) - top) - at.edge);
  }, [current]);
  const versionSwitch = readingActions && tr && reading && info && (
    <button type="button" className="reading-version-switch mt-3 block ui-meta underline" onClick={() => {
      const translation = previousTranslation.current === "older" && reading.older ? "older" : "translation";
      const target = current !== "original" ? "original" : translation;
      const next = reading[target];
      if (!next || !bodyRef.current) return;
      section.current = sectionPosition(bodyRef.current, info, next);
      toggledOriginal.current = target === "original";
      setShown(target);
    }}>{current === "original" ? m.show_translation() : m.show_original()}</button>
  );
  const switchLinks = options.map((option, index) => (
    <a
      key={option.target}
      ref={index === 0 ? switchRef : undefined}
      href={`${toggleSearch(location.search, id, option.target)}#${anchor}`}
      rel="nofollow"
      data-reading-switch=""
      title={option.title}
      className={reading ? "link-ui underline" : buttonVariants({ variant: "link", className: "h-auto px-0 ui-meta" })}
      onClick={(e) => {
        // Leave modified clicks and middle clicks to the browser's default behavior, such as opening a new tab.
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        if (option.target === "older" && older?.html == null) return;
        e.preventDefault();
        restoreSwitch.current = true;
        toggledOriginal.current = option.target === "original";
        setShown(option.target);
      }}
    >
      {option.label}
    </a>
  ));

  // A reply's status and switch sit after its name and time: the source language when the original is
  // shown, or translation provenance, with pending/failure notes beside the original. The model is in the label tooltip.
  const replyControls = kind === "reply" && (tr || display.pending || display.unavailable) ? (() => {
    const label = languageLabel(lang, langCode);
    const parts: ReactNode[] = [];
    if (showing) parts.push(<TranslationLabel key="label" fromLang={label} kind={showing.kind} engine={showing.engine} model={showing.model} fallback={showing.fallback} stale={showing.stale} structureMismatch={showing.structureMismatch} />);
    else if (showingOlder) parts.push(<Fragment key="label"><TranslationLabel fromLang={label} kind={showingOlder.kind} engine={showingOlder.engine} model={showingOlder.model} /> <span className="text-notice-muted">{m.label_older()}</span></Fragment>);
    else {
      parts.push(<span key="label">{m.reading_lang_original({ name: label })}</span>);
      if (display.pending && !display.needsCurrent) parts.push(<span key="pending"><PendingText short wait={display.wait} /></span>);
      if (display.unavailable) parts.push(<span key="unavailable" role="status">{m.translation_unavailable()}</span>);
    }
    if (showing?.reportNotice) parts.push(<span key="notice" role="note" className="text-notice-emphasis">{showing.reportNotice === "open" ? m.report_notice_open() : m.report_notice_retried()}</span>);
    for (const link of switchLinks) parts.push(link);
    return <span className="inline-flex flex-wrap items-center gap-x-4 gap-y-1">{parts.map((part, index) => <span key={index}>{part}{index < parts.length - 1 && <span className="sr-only"> </span>}</span>)}</span>;
  })() : null;
  // The reading layout: what is read is said once, in the byline (view). This row holds only what is left: the switch between the translation and the original, and the notes.
  const view = showing
    ? { text: translationFromText(showing.kind, showing.engine, languageLabel(lang, langCode)), title: showing.model ?? undefined, aiUse: showing.kind !== "human" }
    : showingOlder
      ? { text: translationFromText(showingOlder.kind, showingOlder.engine, languageLabel(lang, langCode)), title: showingOlder.model ?? undefined, aiUse: showingOlder.kind !== "human" }
      : { text: lang === "other" ? languageLabel(lang, langCode) : LANG_LABELS[lang] };
  const languageMenu = reading && readingLanguage && <ReadingLangMenu {...readingLanguage} text={m.reading_other_languages_read()} originalLang={lang} entryId={id} align="start" plain className="inline-block align-baseline"
    onSelectLanguage={target => {
      // Ordinary language choices navigate; only returning from the source switch stays in place.
      if (!tr || current !== "original" || !toggledOriginal.current || target !== tr.lang) return false;
      restoreSwitch.current = true;
      toggledOriginal.current = false;
      setShown("translation");
      return true;
    }} />;
  const readingControls = reading && (current !== "original" || standaloneVersionLinks && !!tr || (display.pending && !display.needsCurrent) || display.unavailable) ? (
    <div className="contents">
      {showing && <TranslationLabel notesOnly kind={showing.kind} engine={showing.engine} fallback={showing.fallback} stale={showing.stale} structureMismatch={showing.structureMismatch} />}
      {showing && !showing.stale && showing.kind === "primary" && !!showing.authorTerms?.length && <details className="min-w-0 ui-meta">
        <summary className="link-ui cursor-pointer underline">{m.author_translation_terms()}</summary>
        <ul className="mt-1 space-y-1">
          {showing.authorTerms.map(term => <li key={term.source} className="break-words"><span lang={sourceTag}>{term.source}</span> → <span lang={showing.lang}>{term.translation}</span></li>)}
        </ul>
      </details>}
      {showingOlder && <span className="ui-meta text-notice-muted">{m.label_older()}</span>}
      {!reported && display.pending && !display.needsCurrent && <span className="ui-meta text-muted-foreground"><PendingText wait={display.wait} /></span>}
      {!reported && display.unavailable && <span role="status" className="ui-meta text-muted-foreground">{m.translation_unavailable()}</span>}
      {showing?.reportNotice && (
        <span role="note" className="ui-meta text-notice-emphasis">
          {showing.reportNotice === "open" ? m.report_notice_open() : m.report_notice_retried()}
        </span>
      )}
      {switchLinks}
    </div>
  ) : null;
  const translationControls = reading ? readingControls : (tr || display.pending || display.unavailable) && (
    <div className={reading ? "contents" : "flex flex-wrap items-center gap-2 ui-meta"}>
      {showing ? (
        <TranslationLabel kind={showing.kind} engine={showing.engine} model={showing.model} fallback={showing.fallback} stale={showing.stale} structureMismatch={showing.structureMismatch} />
      ) : showingOlder ? (
        <>
          <TranslationLabel kind={showingOlder.kind} engine={showingOlder.engine} model={showingOlder.model} />
          <span className="ui-meta text-notice-muted">{m.label_older()}</span>
        </>
      ) : (
        <>
          <Badge variant="secondary" className="text-muted-foreground">{m.label_original()}</Badge>
          {display.pending && !display.needsCurrent && <span className="ui-meta text-muted-foreground"><PendingText wait={display.wait} /></span>}
          {display.unavailable && <span role="status" className="ui-meta text-muted-foreground">{m.translation_unavailable()}</span>}
        </>
      )}
      {showing?.reportNotice && (
        <span role="note" className="ui-meta text-notice-emphasis">
          {showing.reportNotice === "open" ? m.report_notice_open() : m.report_notice_retried()}
        </span>
      )}
      {switchLinks}
    </div>
  );
  return (
    <>
      {showHeading && kind === "topic" && (
        // Keep a structural heading without repeating the start of a titleless post on screen.
        <h1 dir="auto" lang={heading.lang} className={title === null ? "sr-only" : reading ? "reading-title" : "text-2xl font-bold"}>
          {heading.text}
        </h1>
      )}
      {typeof meta === "function" ? meta(info, reading ? readingControls : replyControls, { ...view, lang: readLang }, languageMenu) : meta}
      {kind === "reply" && typeof meta === "function" ? null : reading ? (toolsBefore || (typeof meta !== "function" && translationControls) || toolsAfter) && (
        <div data-reading-tools="" className="flex flex-wrap items-center gap-x-3 gap-y-2 ui-meta text-muted-foreground">
          {toolsBefore}
          {typeof meta !== "function" && translationControls}
          {toolsAfter}
        </div>
      ) : translationControls}
      {display.needsCurrent && (display.wait?.kind === "stopped" && !reported ? <span role="status" className="ui-meta text-muted-foreground"><PendingText wait={display.wait} /></span> : (
        <Suspense fallback={<PendingText short={!waitingNotice || !!tr} />}>
          <BodyTranslationWait key={location.pathname + location.search} entryId={id} notice={waitingNotice} meanwhile={reported ? "previous" : tr ? "chosen" : "original"} paused={display.wait?.kind === "stopped"} />
        </Suspense>
      ))}
      {(info || readingActions) && <ReadingToc title={heading} headings={info?.headings ?? []} lang={bodyTag} bodyRef={bodyRef} versionSwitch={versionSwitch} {...readingActions?.(readLang)} />}
      <div ref={bodyRef} dir="auto" lang={bodyTag} className={reading ? "longread" : "longread longread-compact"} data-reading-body={reading ? "" : undefined} data-quote-entry={quotable ? id : undefined} data-quote-kind={quotable ? kind : undefined} data-quote-handle={quotable ? quoteHandle : undefined} data-quote-version={quotable ? quoteVersion : undefined} data-quote-language={quotable ? languageLabel(readLang, langCode) : undefined} dangerouslySetInnerHTML={{ __html: bodyHtml }} />
      {readingMark && <div ref={endRef} aria-hidden="true" className="h-px -mt-2" />}
      {footer?.(reported)}
    </>
  );
}
