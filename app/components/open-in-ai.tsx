import { createContext, lazy, Suspense, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { afterInitialActivation, afterPageIdle } from "~/lib/initial-activation";
import {
  buildOpenUrl,
  readChoice,
  saveChoice,
  type AiChoice,
} from "~/lib/open-in-ai";
import { Button } from "~/components/ui/button";
import { DropdownMenu, DropdownMenuTrigger } from "~/components/ui/dropdown-menu";
import { QuietBoundary } from "~/components/quiet-boundary";
import { m } from "~/paraglide/messages.js";
import { useAiOpenReturn } from "~/components/use-ai-open-return";
import type { SourceLang } from "~/lib/languages";
import { languageLabel } from "~/lib/language-label";

// "AIで開く": open the chosen AI (ChatGPT, Claude or a user-provided URL template) with a prompt containing the page's Markdown-twin URL
// with a click-issued key for members, or an inert receipt marker for public readers. Store only the AI choice in localStorage.
// Buttons mount after hydration. The native Markdown link is available without JavaScript.
const loadDetails = () => import("./open-in-ai-details");
const MenuItems = lazy(() => loadDetails().then(module => ({ default: module.MenuItems })));
const ChoiceDialog = lazy(() => loadDetails().then(module => ({ default: module.ChoiceDialog })));

const AiOpenContext = createContext<{
  mounted: boolean;
  reading: ReturnType<typeof useAiOpenReturn>;
  owner: string | null;
  setOwner: (owner: string) => void;
} | null>(null);

export function OpenInAiPage({ mdUrl, reader, children }: { mdUrl: string; reader?: boolean; children: ReactNode }) {
  const [mounted, setMounted] = useState(false);
  const [owner, setOwner] = useState<string | null>(null);
  const reading = useAiOpenReturn(mdUrl);
  useEffect(() => afterInitialActivation(() => setMounted(true)), []);
  useEffect(() => {
    if (mounted && !reader) return afterPageIdle(() => { void loadDetails().catch(() => {}); });
  }, [mounted, reader]);
  return <AiOpenContext.Provider value={{ mounted, reading, owner, setOwner }}>{children}</AiOpenContext.Provider>;
}

type OpenInAiProps = { mdUrl: string; mdPath: string; reader?: boolean; showNoScript?: boolean; sourceLang?: SourceLang; readingLang?: SourceLang; reserveSpace?: boolean };

export function OpenInAi(props: OpenInAiProps) {
  const page = useContext(AiOpenContext);
  const control = <OpenInAiControl {...props} />;
  return page ? control : <OpenInAiPage mdUrl={props.mdUrl} reader={props.reader}>{control}</OpenInAiPage>;
}

// mdUrl: this page's token-free absolute Markdown-twin URL. mdPath: the same page's path without a token
// ("Markdownでコピー" fetches it using the session cookie).
function OpenInAiControl({ mdUrl, mdPath, reader = false, showNoScript = true, sourceLang, readingLang, reserveSpace }: OpenInAiProps) {
  const { mounted, reading, owner, setOwner } = useContext(AiOpenContext)!;
  const id = useId();
  const [notice, setNotice] = useState<string | null>(null);
  // Dialog initial values: reread the saved localStorage choice each time the dialog opens, rather than on every render.
  const [initial, setInitial] = useState<AiChoice | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [hasOpenedMenu, setHasOpenedMenu] = useState(false);
  const [dialog, setDialog] = useState<"unused" | "open" | "closed">("unused");
  const setDialogOpen = (open: boolean) => setDialog(open ? "open" : "closed");
  const markdownLink = <a href={mdPath} className="text-sm underline">{m.open_in_ai_noscript()}</a>;
  // The default has no button before hydration. For browsing without JavaScript, <noscript> supplies
  // an ordinary Markdown-twin link without a token, readable with the browser session.
  if (!mounted && !reserveSpace) {
    if (!showNoScript) return null;
    return <noscript>{markdownLink}</noscript>;
  }

  async function open(choice: AiChoice) {
    // Reserve the tab synchronously during the user's gesture. Detach its opener
    // before fetching; creating a tab only after await is blocked by browsers.
    const popup = window.open("about:blank", "_blank");
    if (popup) popup.opener = null;
    const clickedAt = Date.now();
    setNotice(null);
    setOwner(id);
    const attemptId = reading.reset();
    try {
      if (!popup) throw new Error("Popup blocked");
      const body = new FormData();
      body.set("path", mdPath);
      let link: string;
      try {
        const response = await fetch("/open-in-ai/link", { method: "POST", body, credentials: "same-origin", cache: "no-store", referrerPolicy: "no-referrer" });
        if (!response.ok) throw new Error("Link unavailable");
        const result = await response.json() as { url?: unknown };
        if (typeof result.url !== "string") throw new Error("Invalid link response");
        link = result.url;
      } catch (error) {
        if (!reader) throw error;
        popup.location.replace(buildOpenUrl(choice, prompt(mdUrl)));
        return;
      }
      popup.location.replace(buildOpenUrl(choice, prompt(link)));
      reading.start(link, clickedAt, attemptId);
    } catch {
      popup?.close();
      setNotice(m.error_unexpected());
    }
  }

  function prompt(url: string) {
    return sourceLang && readingLang && sourceLang !== readingLang
      ? m.open_in_ai_prompt_translated({ source: languageLabel(sourceLang), reading: languageLabel(readingLang), url })
      : m.open_in_ai_prompt({ url });
  }

  function showDialog() {
    clearReadingNotice();
    setInitial(readChoice());
    setDialogOpen(true);
  }

  function click() {
    const choice = readChoice();
    if (choice) void open(choice);
    else showDialog();
  }

  function clearReadingNotice() {
    if (owner === id) reading.reset();
  }

  const controls = (
    <div inert={!mounted} className={`relative inline-flex max-w-full flex-wrap items-center gap-1 text-sm${mounted ? "" : " invisible"}`}>
      <Button ref={trigger} type="button" variant="outline" title={m.open_in_ai_help()} onClick={click}>
        {m.open_in_ai()}
      </Button>
      {/* Keep the trigger mounted while the popup loads, so the first press and focus stay with it. */}
      <DropdownMenu onOpenChange={open => { if (open) setHasOpenedMenu(true); }}>
        <DropdownMenuTrigger onClick={clearReadingNotice} aria-label={m.open_in_ai_menu()} render={<Button variant="outline" size="icon" />}><ChevronDown aria-hidden="true" /></DropdownMenuTrigger>
        {hasOpenedMenu && <Suspense fallback={null}>
          <MenuItems mdUrl={mdUrl} mdPath={mdPath} onCopy={clearReadingNotice} onNotice={setNotice} showDialog={showDialog} />
        </Suspense>}
      </DropdownMenu>
      <span role="status" className="ui-meta text-muted-foreground empty:sr-only">
        {notice}
      </span>
      <p role="status" className="basis-full ui-meta text-muted-foreground empty:sr-only">{owner === id && reading.notRead ? m.open_in_ai_not_read({ copy: m.open_in_ai_copy_md() }) : null}</p>
      {dialog !== "unused" && <Suspense fallback={null}>
        <ChoiceDialog trigger={trigger} initial={initial} reader={reader} open={dialog === "open"} onOpenChange={setDialogOpen} onChoice={choice => {
          saveChoice(choice);
          setDialogOpen(false);
          void open(choice);
        }} />
      </Suspense>}
    </div>
  );
  return <QuietBoundary fallback={markdownLink}>{controls}</QuietBoundary>;
}
