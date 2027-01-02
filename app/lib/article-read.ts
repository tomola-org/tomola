import type { SourceLang } from "./languages";
import { documentKey } from "./reading-document";
import { SHARE_LANG_PARAM } from "./share-language";
import { topicPageKey } from "./topic-page";

// Read the small reply to the end: an unread, compressed body can keep the request
// open in the browser, so the page never settles.
const drain = (response: Response) => response.arrayBuffer();

// Each tab remembers successful reports for a fixed window across reloads.
const readStorageKey = "tomola:read-dedupe:v1";
const readLifetime = 1_800_000;
const maxReads = 100;
const fallbackReads = new Map<string, number>();
const inFlightReads = new Set<string>();
let arrivalClaimed = false;

// A reload keeps the referrer but forgets the claim. An article already counted in
// this tab shows that the arrival was used.
function countedInTab() {
  try {
    const saved: Record<string, number> = JSON.parse(sessionStorage.getItem(readStorageKey) ?? "{}");
    return Object.values(saved).some(expiry => expiry > Date.now());
  } catch { return false; }
}

function articleSource(url: URL, first: boolean) {
  const internal = { internal: true, shared: false, referrerHost: "" };
  if (!first) return internal;

  const direct = (window.history.state?.key ?? "default") === documentKey;
  if (!direct && countedInTab()) return internal;
  const shared = direct && url.searchParams.has(SHARE_LANG_PARAM);
  let referrer: URL | undefined;
  try { if (document.referrer) referrer = new URL(document.referrer); } catch { /* No usable referrer. */ }
  if (referrer && referrer.origin === location.origin && /^\/v\/[^/]+\/embed\/?$/.test(referrer.pathname)) {
    return { internal: false, shared, embedded: true, referrerHost: "" };
  }
  const referrerHost = referrer?.hostname ?? "";
  if (!direct && (!referrerHost || referrerHost === location.hostname)) return internal;
  return { internal: false, shared, referrerHost };
}

function pruneReads(reads: Map<string, number>, now: number) {
  for (const [key, expiry] of reads) if (!(expiry > now)) reads.delete(key);
  while (reads.size > maxReads) reads.delete(reads.keys().next().value!);
}

function rememberRead(key: string, now: number, save = false): boolean {
  try {
    const saved: Record<string, number> = JSON.parse(sessionStorage.getItem(readStorageKey) ?? "{}");
    const reads = new Map(Object.entries(saved).sort((a, b) => a[1] - b[1]));
    if (save) {
      reads.delete(key);
      reads.set(key, now + readLifetime);
    }
    pruneReads(reads, now);
    if (save || reads.size !== Object.keys(saved).length) {
      sessionStorage.setItem(readStorageKey, JSON.stringify(Object.fromEntries(reads)));
    }
    if (reads.has(key)) return true;
  } catch {
    if (save) fallbackReads.set(key, now + readLifetime);
  }
  pruneReads(fallbackReads, now);
  return fallbackReads.has(key);
}

// The marks and evidence live only in this document. Returning to a display
// resumes its timer. Reloading loses the evidence and can undercount reads.
type Display = {
  older: boolean;
  endSeen: boolean;
  endMark?: string;
  confirmMark?: string;
  remaining: number;
  input: boolean;
  active?: { update: () => void; stop: () => void };
};
const displays = new Map<string, Display>();
const inputs = ["wheel", "touchstart", "pointerdown", "keydown", "pointermove"];

function observeInput(onInput: () => void) {
  function input(event: Event) {
    if (!event.isTrusted || document.visibilityState !== "visible") return;
    if (event.type === "pointermove" && !(event as PointerEvent).movementX && !(event as PointerEvent).movementY) return;
    onInput();
  }
  for (const name of inputs) document.addEventListener(name, input, { capture: true, passive: true });
  return () => {
    for (const name of inputs) document.removeEventListener(name, input, true);
  };
}

export function markTopicRead(page: string, lang: SourceLang, isTranslated: boolean, mark?: string,
  target?: Element | null, older = false): () => void {
  const url = new URL(page, location.href);
  const key = `${url.pathname}:${lang}:${isTranslated ? "tr" : "orig"}`;
  const displayedPage = topicPageKey(url.pathname, url.search);
  const current = () => topicPageKey(location.pathname, location.search) === displayedPage;
  const post = (body: object) => fetch(`${url.pathname}/translations${location.search}`, {
    method: "POST", credentials: "same-origin", redirect: "error",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids: [], ...body }),
  });
  function report() {
    if (inFlightReads.has(key) || rememberRead(key, Date.now())) return displays.get(key);
    inFlightReads.add(key);
    const display: Display = { older, endSeen: false, remaining: 10_000, input: false };
    displays.delete(key);
    displays.set(key, display);
    while (displays.size > maxReads) displays.delete(displays.keys().next().value!);
    // Another article can open before this request settles. Only the claimant can release the source.
    const first = !arrivalClaimed;
    arrivalClaimed = true;
    const releaseArrival = () => { if (first) arrivalClaimed = false; };
    void post({
      intent: "read", ...articleSource(url, first), shown: isTranslated ? "translation" : "original", mark,
    }).then(async response => {
      if (!response.ok) {
        releaseArrival();
        return drain(response);
      }
      const result = await response.json();
      if (result?.counted === true) {
        rememberRead(key, Date.now(), true);
        display.endMark = result.endMark;
        display.confirmMark = result.confirmMark;
      }
    }, releaseArrival).catch(() => {}).finally(() => {
      inFlightReads.delete(key);
      if (!display.endMark && !display.confirmMark) displays.delete(key);
      display.active?.update();
    });
    return display;
  }

  let display: Display | undefined;
  let observer: IntersectionObserver | undefined;
  let visibleSince: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let removeInput: (() => void) | undefined;
  function pause() {
    if (display && visibleSince !== undefined) {
      display.remaining = Math.max(0, display.remaining - (performance.now() - visibleSince));
      visibleSince = undefined;
    }
    clearTimeout(timer);
    removeInput?.();
    removeInput = undefined;
  }
  function stop() {
    document.removeEventListener("visibilitychange", update);
    pause();
    observer?.disconnect();
    observer = undefined;
    if (display?.active?.update === update) display.active = undefined;
  }
  function trackRead(open: Display, pending: boolean) {
    pause();
    if (navigator.webdriver === true || (!pending && !open.confirmMark)) return false;
    if (!open.input) removeInput = observeInput(() => {
      if (current()) open.input = true;
      update();
    });
    if (open.remaining > 0) {
      visibleSince = performance.now();
      timer = setTimeout(update, Math.ceil(open.remaining));
    } else if (open.input && open.confirmMark) {
      const mark = open.confirmMark;
      open.confirmMark = undefined;
      void post({ intent: "confirm", mark }).then(drain).catch(() => {});
      return false;
    }
    return true;
  }
  function trackEnd(open: Display, pending: boolean) {
    if (!target || typeof IntersectionObserver === "undefined" || (!pending && !open.endMark)) return false;
    if (open.endSeen) {
      observer?.disconnect();
      observer = undefined;
      if (!open.endMark) return true;
      const mark = open.endMark;
      open.endMark = undefined;
      void post({ intent: "end", mark }).then(drain).catch(() => {});
      return false;
    }
    if (!observer) {
      // The main text ends where its footnotes start, if it has any. The mark after
      // the body still applies, such as when the body is replaced.
      const notes = target.previousElementSibling?.querySelector("section[data-footnotes]");
      const active = new IntersectionObserver(entries => {
        if (observer !== active || document.visibilityState !== "visible" || !current()) return;
        // Following a footnote link can show the notes without reaching the end of the text.
        if (entries.some(entry => entry.isIntersecting && (!notes || entry.target !== notes
          || (entry.boundingClientRect.top >= 0 && !document.querySelector("section[data-footnotes] :target"))))) {
          open.endSeen = true;
          update();
        }
      });
      observer = active;
      observer.observe(target);
      if (notes) observer.observe(notes);
    }
    return true;
  }
  function update() {
    if (!current()) return stop();
    if (display && displays.get(key) !== display) return stop();
    if (document.visibilityState !== "visible") {
      pause();
      observer?.disconnect();
      observer = undefined;
      return;
    }
    display ??= report();
    if (!display || display.older !== older) return stop();
    if (display.active?.update !== update) {
      display.active?.stop();
      display.active = { update, stop };
    }
    const pending = inFlightReads.has(key);
    const reading = trackRead(display, pending);
    const ending = trackEnd(display, pending);
    if (!pending && !display.endMark && !display.confirmMark) displays.delete(key);
    if (!reading && !ending) stop();
  }
  document.addEventListener("visibilitychange", update, { passive: true });
  update();
  return stop;
}
