import { useEffect, useRef, useState, type FormEvent } from "react";
import { flushSync } from "react-dom";
import { Link, useNavigate } from "react-router";
import type { AiQuestionLabels } from "~/lib/ai-question-labels.server";
import type { Lang } from "~/lib/languages";
import { AI_QUESTION_ERRORS, type AiQuestionError, type AiQuestionResponse } from "~/lib/ai-questions";
import { OpenInAi } from "./open-in-ai";
import { AiQuestionAnswerView } from "./ai-question-answer";
import { NushiPendingText } from "./nushi-pending-text";
import { Button } from "./ui/button";
import { Textarea } from "./ui/textarea";
import { Label } from "./ui/label";

type Turn = { question: string; response: AiQuestionResponse };
type QuestionView = { path: string; village?: boolean; targetLabel: string; language: Lang; labels: AiQuestionLabels; maxQuestionChars: number; aiOpen?: { mdUrl: string; mdPath: string } };
export function QuestionScreen({ view }: { view: QuestionView }) {
  const { labels } = view;
  const navigate = useNavigate();
  const [question, setQuestion] = useState("");
  const [result, setResult] = useState<Turn | null>(null);
  const [history, setHistory] = useState<Turn[]>([]);
  const [destination, setDestination] = useState<{ kind: "topic" | "reply"; threadId?: number; village?: string; label: string; prefix: string } | null>(null);
  const [busy, setBusy] = useState<"ask" | "action" | null>(null);
  const [error, setError] = useState<AiQuestionError | null>(null);
  const [reportOpen, setReportOpen] = useState(false);
  const [consent, setConsent] = useState(false);
  const [reported, setReported] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const action = `${view.path}/ask/action?${new URLSearchParams({ lang: view.language })}`;

  const clear = () => {
      controller.current?.abort();
      // Clear before a document can enter the browser's back/forward cache.
      flushSync(() => { setQuestion(""); setResult(null); setHistory([]); setDestination(null); setError(null); setReportOpen(false); setConsent(false); setReported(false); setBusy(null); });
  };
  useEffect(() => {
    const logout = (event: SubmitEvent) => {
      if (event.target instanceof HTMLFormElement && new URL(event.target.action).pathname === "/logout") clear();
    };
    window.addEventListener("pagehide", clear);
    document.addEventListener("submit", logout, true);
    return () => { document.removeEventListener("submit", logout, true); window.removeEventListener("pagehide", clear); controller.current?.abort(); };
  }, []);

  async function send(payload: unknown, kind: "ask" | "action"): Promise<Record<string, unknown> | null> {
    controller.current?.abort();
    const current = new AbortController();
    controller.current = current;
    setBusy(kind); setError(null);
    try {
      const response = await fetch(action, { method: "POST", redirect: "error", cache: "no-store", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), signal: current.signal });
      const body = await response.json() as Record<string, unknown>;
      if (current.signal.aborted) return null;
      if (!response.ok || body.error) {
        setError(AI_QUESTION_ERRORS.includes(body.error as AiQuestionError) ? body.error as AiQuestionError : "unavailable");
        return null;
      }
      return body;
    } catch { if (!current.signal.aborted) setError("unavailable"); return null; }
    finally { if (!current.signal.aborted) setBusy(null); }
  }
  async function ask(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const submitted = question.trim();
    if (!submitted) return;
    setResult(null); setReportOpen(false); setConsent(false); setReported(false);
    const body = await send({ intent: "ask", question: submitted, history: history.map(turn => ({ question: turn.question, answer: turn.response })) }, "ask");
    if (body) {
      const { destination: nextDestination, ...response } = body;
      const turn = { question: submitted, response: response as AiQuestionResponse };
      setHistory(previous => [...previous, turn].slice(-3));
      setResult(turn);
      setDestination((nextDestination as typeof destination) ?? null);
      setQuestion("");
    }
  }
  async function makeDraft() {
    if (!result) return;
    const response = await send({ intent: "draft", question: result.question, response: result.response, ...(destination ? { destination } : {}) }, "action");
    if (typeof response?.draftUrl === "string" && /^\/drafts\/[1-9]\d*$/.test(response.draftUrl)) await navigate(response.draftUrl);
  }
  async function report() {
    if (!result || !consent) return;
    const response = await send({ intent: "report", question: result.question, response: result.response, consent }, "action");
    if (response?.reported === true) { setReported(true); setReportOpen(false); }
  }
  return <main className="reading-column space-y-6">
    <Link className="underline ui-meta" to={view.path}>{view.village ? labels.backVillage : labels.back}</Link>
    <h1 className="text-2xl font-bold">{labels.title}</h1>
    <p>{view.village ? labels.villageIntro : labels.intro}</p>
    <p className="ui-help text-muted-foreground">{labels.privacy}</p>
    <p className="ui-help text-muted-foreground">{labels.daily}</p>
    {history.slice(0, -1).map((turn, index) => <details key={index}><summary className="break-words">{turn.question}</summary><AiQuestionAnswerView content={turn.response} labels={labels} idPrefix={`previous-${index}`} /></details>)}
    <Button type="button" variant="ghost" onClick={clear}>{labels.clear}</Button>
    {/* POST also prevents pre-hydration/native submission from putting a question in a URL. */}
    <form method="post" action={action} autoComplete="off" onSubmit={ask} className="space-y-3">
      <Label htmlFor="ai-question">{labels.question}</Label>
      <Textarea id="ai-question" name="question" value={question} onChange={event => setQuestion(event.target.value)} maxLength={view.maxQuestionChars} required disabled={busy !== null} />
      <Button type="submit" pending={busy !== null} disabled={busy !== null}>{labels.submit}</Button>
    </form>
    {busy === "ask" && <p role="status" data-nushi-status className="ui-help text-muted-foreground"><NushiPendingText label={labels.pending} /></p>}
    {busy === "action" && <p role="status" className="ui-help">{labels.busy}</p>}
    {error && <p role="alert">{labels.errors[error]}</p>}
    {result && <section className="space-y-5" aria-label={labels.answerFor}>
      <p className="whitespace-pre-wrap break-words"><strong>{labels.answerFor}</strong>{" "}{result.question}</p>
      <AiQuestionAnswerView content={result.response} labels={labels} />
      <div className={result.response.answer.status === "not_confirmed" || result.response.answer.askPerson ? "space-y-2 rounded border p-4 bg-muted" : "space-y-2 border-t pt-4"}>
        <p className="ui-help text-muted-foreground">{view.village ? labels.villageDraftNotice : labels.draftNotice}</p>
        <p className="ui-meta">{labels.destination} {destination?.kind === "reply" && destination.threadId ? <Link className="underline" to={`/t/${destination.threadId}`}>{destination.label}</Link> : destination?.label || (view.village ? labels.chooseDestination : view.targetLabel)}</p>
        <p className="whitespace-pre-wrap break-words">{destination?.prefix}{result.question}</p>
        <Button variant="outline" type="button" className="h-auto min-h-8 max-w-full whitespace-normal py-1.5" disabled={busy !== null} onClick={makeDraft}>{view.village ? labels.createDraft : labels.toAuthor}</Button>
      </div>
      <div className="space-y-3">
        {reported ? <p role="status">{labels.reported}</p> : <Button type="button" variant="ghost" disabled={busy !== null} onClick={() => { setReportOpen(!reportOpen); setConsent(false); }}>{labels.report}</Button>}
        {reportOpen && !reported && <div className="space-y-3 rounded-lg border p-3">
          <label className="flex items-start gap-2"><input type="checkbox" checked={consent} onChange={event => setConsent(event.target.checked)} disabled={busy !== null} />{view.village ? labels.villageReportConsent : labels.reportConsent}</label>
          <Button type="button" onClick={report} disabled={!consent || busy !== null}>{labels.reportSend}</Button>
        </div>}
      </div>
    </section>}
    {view.aiOpen && <OpenInAi mdUrl={view.aiOpen.mdUrl} mdPath={view.aiOpen.mdPath} reader={false} />}
  </main>;
}
