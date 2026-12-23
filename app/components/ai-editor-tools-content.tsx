import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { m } from "~/paraglide/messages.js";
import { Button } from "./ui/button";
import { AiQuestionAnswerView } from "./ai-question-answer";
import { NushiPendingText } from "./nushi-pending-text";
import { AI_QUESTION_LIMITS, type AiQuestionResponse } from "~/lib/ai-questions";
import { workshopExcerpt } from "~/lib/workshop-excerpt";
import { AiWrite } from "~/components/ai-write";
import type { AiEditorToolsProps } from "~/components/ai-editor-tools";

// Writing with an AI is one entry: the button opens a panel that holds both asking an AI and pasting its text back.
export default function AiEditorToolsContent({ candidate, onCandidateChange, privateAsk, privateAskVillage, ...props }: AiEditorToolsProps) {
  const [own, setOwn] = useState("");
  return <><AiWrite {...props} candidate={candidate ?? own} onCandidateChange={onCandidateChange ?? setOwn} />{privateAsk && <Workshop key={`${props.ownerId}:${props.threadId ?? ""}:${props.draft?.id ?? ""}`} threadId={props.threadId} defaultVillage={privateAskVillage} labels={privateAsk} />}</>;
}

function Workshop({ threadId, defaultVillage, labels }: { threadId?: number; defaultVillage?: string; labels: NonNullable<AiEditorToolsProps["privateAsk"]> }) {
  const root = useRef<HTMLDetailsElement>(null);
  const controller = useRef<AbortController | null>(null);
  const target = useRef("");
  const selection = useRef<{ body: string; question: string } | null>(null);
  const pressed = useRef<{ pointerId: number; button: HTMLElement; question: string } | null>(null);
  const [selected, setSelected] = useState(false);
  const readDraft = useCallback(() => {
    const body = root.current?.closest("form")?.querySelector<HTMLTextAreaElement>('textarea[name="body"]');
    if (!body) return "";
    const visual = body.closest('[data-rich-editor-active="true"]')?.querySelector(".ProseMirror");
    const range = document.getSelection();
    const inside = visual && range && !range.isCollapsed && visual.contains(range.anchorNode) && visual.contains(range.focusNode);
    const excerpt = workshopExcerpt(body, visual ? inside ? range.toString() : null : undefined);
    if (excerpt.selected || (visual ?? body) === document.activeElement || selection.current?.body !== body.value) {
      selection.current = excerpt.selected ? { body: body.value, question: excerpt.question } : null;
      setSelected(excerpt.selected);
    }
    return selection.current?.question ?? excerpt.question;
  }, []);
  useEffect(() => {
    const form = root.current?.closest("form");
    const body = form?.querySelector<HTMLTextAreaElement>('textarea[name="body"]');
    const editor = body?.closest("[data-rich-editor-active]");
    const forgetSelection = () => {
      selection.current = null;
      pressed.current = null;
      setSelected(false);
    };
    const mode = new MutationObserver(() => {
      forgetSelection();
      // The hidden textarea stays mounted and would restore its old range on return.
      if (body && body.selectionStart !== body.selectionEnd) body.setSelectionRange(body.selectionEnd, body.selectionEnd);
    });
    if (editor) mode.observe(editor, { attributes: true, attributeFilter: ["data-rich-editor-active"] });
    const release = (event: PointerEvent) => {
      const press = pressed.current;
      if (!press || press.pointerId !== event.pointerId) return;
      // Touch can implicitly capture the pointer even when released outside the button.
      if (event.type === "pointerup" && press.button.contains(document.elementFromPoint(event.clientX, event.clientY))) return;
      forgetSelection();
      readDraft();
    };
    readDraft();
    document.addEventListener("pointerup", release, true);
    document.addEventListener("pointercancel", release, true);
    document.addEventListener("selectionchange", readDraft);
    form?.addEventListener("select", readDraft);
    form?.addEventListener("input", readDraft);
    return () => {
      mode.disconnect();
      document.removeEventListener("pointerup", release, true);
      document.removeEventListener("pointercancel", release, true);
      document.removeEventListener("selectionchange", readDraft);
      form?.removeEventListener("select", readDraft);
      form?.removeEventListener("input", readDraft);
    };
  }, [readDraft]);
  const [history, setHistory] = useState<{ question: string; answer: AiQuestionResponse }[]>([]);
  const [busy, setBusy] = useState<"ask" | "report" | null>(null);
  const [error, setError] = useState(false);
  const [consent, setConsent] = useState(false);
  const [reported, setReported] = useState(false);
  const path = useCallback((form: HTMLFormElement | null | undefined) => {
    if (threadId) return `/t/${threadId}/ask/action`;
    const village = form?.querySelector<HTMLInputElement>('[name="village"]')?.value || defaultVillage;
    return village ? village.startsWith("@") ? `/v/personal/${encodeURIComponent(village.slice(1))}/ask/action` : `/v/${encodeURIComponent(village)}/ask/action` : "";
  }, [threadId, defaultVillage]);
  const clear = useCallback(() => { controller.current?.abort(); setHistory([]); setBusy(null); setError(false); setConsent(false); setReported(false); }, []);
  useEffect(() => {
    const form = root.current?.closest("form");
    const changed = () => {
      const next = path(form);
      if (next !== target.current) { target.current = next; clear(); }
    };
    const hidden = () => flushSync(clear);
    form?.addEventListener("change", changed);
    form?.addEventListener("input", changed);
    const observer = form ? new MutationObserver(changed) : null;
    observer?.observe(form!, { subtree: true, attributes: true, attributeFilter: ["value"] });
    const logout = (event: SubmitEvent) => { if (event.target instanceof HTMLFormElement && new URL(event.target.action).pathname === "/logout") clear(); };
    document.addEventListener("submit", logout, true);
    window.addEventListener("pagehide", hidden);
    return () => { controller.current?.abort(); observer?.disconnect(); form?.removeEventListener("change", changed); form?.removeEventListener("input", changed); window.removeEventListener("pagehide", hidden); document.removeEventListener("submit", logout, true); };
  }, [path, clear]);
  async function ask(event: React.MouseEvent) {
    const form = root.current?.closest("form");
    const action = path(form);
    // Moving focus to the button can collapse the editor's selection before click.
    // Assistive technology may click without a press, so read the draft then.
    const question = (event.detail ? pressed.current?.question : undefined) ?? readDraft();
    pressed.current = null;
    if (!action || !question) { setError(true); return; }
    const prior = target.current === action ? history : [];
    target.current = action;
    controller.current?.abort();
    const request = new AbortController();
    controller.current = request;
    setBusy("ask"); setError(false); setConsent(false); setReported(false);
    try {
      const response = await fetch(action, { method: "POST", credentials: "same-origin", redirect: "error", cache: "no-store", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ intent: "ask", workshop: true, question, history: prior }), signal: request.signal });
      if (!response.ok) throw new Error("Unavailable");
      const { destination: _destination, ...answer } = await response.json();
      if (!request.signal.aborted && target.current === action) setHistory([...prior, { question, answer }].slice(-3));
    } catch { if (!request.signal.aborted) setError(true); }
    finally { if (!request.signal.aborted) setBusy(null); }
  }
  async function report() {
    const latest = history.at(-1);
    if (!latest || !consent || busy !== null || !target.current) return;
    const request = new AbortController();
    controller.current = request;
    setBusy("report");
    try {
      const response = await fetch(target.current, { method: "POST", credentials: "same-origin", redirect: "error", cache: "no-store", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ intent: "report", question: latest.question, response: latest.answer, consent: true }), signal: request.signal });
      if (!response.ok) throw new Error("Unavailable");
      if (!request.signal.aborted) setReported(true);
    } catch { if (!request.signal.aborted) setError(true); }
    finally { if (!request.signal.aborted) setBusy(null); }
  }
  return <details ref={root} className="space-y-2">
    <summary className="cursor-pointer underline">{m.nushi_workshop()}</summary>
    <p className="ui-help">{labels.privacy}</p>
    <p className="ui-help" role="status">{selected
      ? m.nushi_workshop_selection({ count: AI_QUESTION_LIMITS.workshopChars })
      : m.nushi_workshop_help({ count: AI_QUESTION_LIMITS.workshopChars })}</p>
    <Button type="button" disabled={busy !== null} onPointerDown={event => {
      if (event.isPrimary && event.button === 0) pressed.current = { pointerId: event.pointerId, button: event.currentTarget, question: readDraft() };
    }} onClick={ask}>{m.nushi_workshop_send()}</Button>
    <Button type="button" variant="ghost" onClick={clear}>{labels.clear}</Button>
    {busy === "ask" && <p role="status" data-nushi-status className="ui-help text-muted-foreground"><NushiPendingText label={labels.pending} /></p>}
    {busy === "report" && <p role="status">{labels.busy}</p>}
    {error && <p role="alert">{labels.errors.unavailable}</p>}
    {history.map((turn, index) => <div key={index}><AiQuestionAnswerView content={turn.answer} labels={labels} idPrefix={`workshop-${index}`} /></div>)}
    {history.length > 0 && <><p className="ui-help">{m.nushi_workshop_return()}</p>
      {reported ? <p role="status">{labels.reported}</p> : <details><summary>{labels.report}</summary><label className="block"><input type="checkbox" checked={consent} onChange={event => setConsent(event.target.checked)} /> {labels.villageReportConsent}</label><Button type="button" disabled={!consent || busy !== null} onClick={report}>{labels.reportSend}</Button></details>}</>}
  </details>;
}
