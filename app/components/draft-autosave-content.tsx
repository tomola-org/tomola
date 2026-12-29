import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { useActionData, useLocation, useNavigation } from "react-router";
import { baseOf, draftStoreForOwner, orBlank, localDraftKey, localDraftStore, type DraftStore, type LocalDraft, type ServerDraftLink } from "~/lib/local-draft";
import { snapshotOf, unpack, autosaveFields, applyDraftOptions, type DraftOptions } from "~/lib/draft-fields";
import { keepDraft } from "~/lib/set-aside-drafts";
import type { AutosavedDraft, AutosaveRequest } from "~/lib/draft-autosave";
import { m } from "~/paraglide/messages.js";
import { FormLanguageChangeContext } from "~/components/form-contexts";
import { afterInitialActivation } from "~/lib/initial-activation";
import { Button } from "~/components/ui/button";

const DELAY = 2500;
// Leave room below Fetch's shared 64 KiB keepalive body quota.
const KEEPALIVE_BODY_LIMIT = 60 * 1024;
const capture = (form: HTMLFormElement) => snapshotOf(new FormData(form));
// Departure checks keep the existing whitespace rules; saves and replay detection use exact text.
const comparable = (snapshot: string) => {
  try { return JSON.stringify((JSON.parse(snapshot) as [string, string][]).map(([name, value]) => [name, name === "title" || name === "body" ? value.replace(/\r\n?/g, "\n").trim() : value])); }
  catch { return snapshot; }
};
type SavedAction = { saved?: boolean; version?: number; signingView?: string; altRemoved?: boolean; previewFailed?: boolean; error?: string | null };
export default function DraftAutosave({ owner, scope, startTitle = "", startBody, draft, initialCopied = false, onSaved, onLinked, onRestore, newTopic = false, store = localDraftStore, recovered, recoveryToken, onSaveStatus }: {
  owner: string; scope: string; startTitle?: string; startBody: string; initialCopied?: boolean; draft?: { id: number; version: number; options: DraftOptions };
  onSaved?: (saved: AutosavedDraft) => void; onLinked?: (id: number | undefined) => void; onRestore?: (fields: FormData) => void; newTopic?: boolean; store?: DraftStore; recovered?: LocalDraft | null;
  recoveryToken?: string; onSaveStatus?: (message: string) => void;
}) {
  const ownedStore = useMemo(() => draftStoreForOwner(owner, store), [owner, store]);
  const { read: readLocalDraft, write: writeLocalDraft, remove: removeLocalDraft } = ownedStore;
  const holder = useRef<HTMLParagraphElement>(null);
  const callback = useRef(onSaved);
  callback.current = onSaved;
  const linkedCallback = useRef(onLinked);
  linkedCallback.current = onLinked;
  const restoreCallback = useRef(onRestore);
  restoreCallback.current = onRestore;
  const language = useContext(FormLanguageChangeContext);
  const [status, setStatus] = useState<"" | "saving" | "saved" | "failed" | "missing">("");
  const statusRef = useRef(status);
  useEffect(() => { statusRef.current = status; }, [status]);
  const [copied, setCopied] = useState(initialCopied);
  const [missing, setMissing] = useState(false);
  const [unsavedMaterial, setUnsavedMaterial] = useState(false);
  const [localFailed, setLocalFailed] = useState(false);
  const recoverMissing = useRef<(() => void) | null>(null);
  const navigation = useNavigation();
  const action = useActionData<SavedAction>();
  const submitted = useRef<string | null>(null);
  const acknowledge = useRef<((snapshot: string, action: SavedAction) => void) | null>(null);
  const location = useLocation();
  const stopped = useRef(false);
  const forgetLocal = useRef((_leaving = true) => {});
  const link = useRef<ServerDraftLink | undefined>(draft);
  const paused = useRef(false);
  const previewSubmitted = useRef(false);
  const lastSaved = useRef<AutosavedDraft | null>(null);
  const initialDraft = useRef(draft);
  initialDraft.current = draft;
  useEffect(() => {
    const element = holder.current?.closest("form");
    if (!element) return;
    const form: HTMLFormElement = element;
    let key = localDraftKey(owner, scope);
    const loaderBase = baseOf(startTitle, startBody);
    let base = loaderBase;
    const record = newTopic ? recovered : readLocalDraft(key);
    const keep = (value: LocalDraft) => {
      const written = keepDraft(key, value, ownedStore);
      setLocalFailed(!written);
      if (written) delete form.dataset.draftPreserve;
      else form.dataset.draftPreserve = "blocked";
      return written;
    };
    forgetLocal.current = (leaving = true) => {
      const previous = readLocalDraft(key);
      const preserving = Boolean(form.dataset.draftPreserve);
      if (preserving && previous && !keep(previous)) return;
      // The keeper can clean up after this listener. Keep the obligation
      // visible until the form leaves so it cannot clear the protected copy.
      if (preserving && leaving) form.dataset.draftPreserve = "retained";
      removeLocalDraft(key);
    };
    const rememberedServer = record?.server && (newTopic || record.server.id === initialDraft.current?.id && record.server.version === initialDraft.current.version) ? record.server : undefined;
    if (!newTopic && record?.server && !rememberedServer) {
      if (keep(record)) removeLocalDraft(key);
    }
    const cancelRestore = afterInitialActivation(() => {
      const remembered = record?.fields ?? rememberedServer?.attempted ?? rememberedServer?.snapshot;
      if (newTopic && record && remembered) {
        const current = new FormData(form);
        const text = baseOf(String(current.get("title") ?? ""), String(current.get("body") ?? ""));
        if (text === base || text === baseOf(record.title, record.body)) {
          try {
            const restored = unpack(remembered);
            restoreCallback.current?.(restored);
            language?.current?.(String(restored.get("lang") ?? ""));
          } catch { /* A damaged device record cannot change the writing controls. */ }
        }
      }
    });
    link.current = rememberedServer ?? initialDraft.current;
    stopped.current = false;
    paused.current = false;
    let attempted = rememberedServer?.attempted;
    let verified = !newTopic;
    let pending: Promise<AutosavedDraft | null> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;
    let fork = false;
    let previewQueued = false;
    previewSubmitted.current = false;
    const initial = new FormData(form);
    let observed = snapshotOf(initial);
    setUnsavedMaterial(Boolean(initial.get("aiMaterial")?.toString().trim()));
    if (initial.has("title")) initial.set("title", startTitle);
    initial.set("body", startBody);
    if (initialDraft.current) applyDraftOptions(initial, initialDraft.current.options);
    const pristine = snapshotOf(initial);
    // Loading this helper can finish after native edits. Only the server's
    // starting text, not those edits, has already been acknowledged.
    let snapshot = initialDraft.current ? pristine : "";
    if (rememberedServer?.snapshot) {
      try { snapshot = snapshotOf(unpack(rememberedServer.snapshot)); }
      catch { /* Use the current loader on a damaged older snapshot. */ }
    }
    if (!newTopic) form.dataset.draftBase = base;
    let recoveryProtected = newTopic;
    const cannotPersist = () => stopped.current || disposed || !ownedStore.active();
    const cannotWrite = () => paused.current || cannotPersist();
    const persist = (values?: FormData, captured?: string) => {
      if (cannotPersist() || !newTopic && !link.current) return;
      const current = values ?? new FormData(form);
      const title = String(current.get("title") ?? ""), body = String(current.get("body") ?? "");
      // Unchanged loader text must wait for recovery. New edits can be kept
      // immediately, but first protect any writing the keeper has not restored.
      const draftFields = captured ?? snapshotOf(current);
      const deciding = !newTopic && form.dataset.draftRecovery !== "ready" && base === loaderBase;
      // After protecting the previous device copy, returning to the
      // original text is an edit too. Otherwise a late recovery restores
      // the intermediate text the writer just removed.
      if (deciding && !recoveryProtected && draftFields === pristine) return;
      if (!recoveryProtected || form.dataset.draftPreserve) {
        const previous = readLocalDraft(key);
        // A copy of the acknowledged server text is not unsent writing.
        if (previous && (form.dataset.draftPreserve || deciding && previous.pending && previous.fields !== draftFields
          || baseOf(previous.title, previous.body) !== base && (orBlank(previous.title) !== title || previous.body !== body))
          && !keep(previous)) return;
        recoveryProtected = true;
      }
      const written = writeLocalDraft(key, { title, body, base, savedAt: Date.now(),
        fields: draftFields, pending: draftFields !== snapshot,
        ...(link.current ? { server: { ...link.current, snapshot, attempted } } : {}) });
      setLocalFailed(!written);
    };
    const setField = (name: string, value: string) => {
      let input = form.querySelector<HTMLInputElement>(`input[name="${name}"]`);
      if (!input) { input = document.createElement("input"); input.type = "hidden"; input.name = name; input.dataset.autosaveLink = ""; form.append(input); }
      input.value = value;
    };
    const unlink = (forget = true) => {
      link.current = undefined;
      lastSaved.current = null;
      attempted = undefined;
      snapshot = pristine;
      fork = false;
      verified = false;
      linkedCallback.current?.(undefined);
      for (const input of form.querySelectorAll<HTMLInputElement>('input[data-autosave-link]')) input.remove();
      if (forget) forgetLocal.current(false);
    };
    if (newTopic && !link.current) unlink(false);
    const attach = (saved: AutosavedDraft | ServerDraftLink, notify = true) => {
      if (!newTopic && link.current && saved.id !== link.current.id) {
        const previous = readLocalDraft(key);
        const current = new FormData(form);
        if (previous?.server?.id === link.current.id && previous.body === current.get("body") && orBlank(previous.title) === (current.get("title") ?? "")) removeLocalDraft(key);
        key = localDraftKey(owner, `draft:${saved.id}`);
        if ("body" in saved) base = baseOf(saved.title, saved.body);
      }
      link.current = { id: saved.id, version: saved.version };
      linkedCallback.current?.(saved.id);
      if (newTopic) { setField("fromDraft", String(saved.id)); setField("fromDraftVersion", String(saved.version)); }
      else setField("version", String(saved.version));
      if ("signingView" in saved) {
        setField("signingView", saved.signingView);
        if (notify) callback.current?.(saved);
      }
    };
    if (link.current) {
      attach(link.current);
      if (verified && snapshot === capture(form)) {
        setStatus("saved");
        form.dispatchEvent(new CustomEvent("tomola:form-saved", { detail: unpack(snapshot) }));
      }
    }
    const schedule = () => { clearTimeout(timer); if (!cannotWrite() && !previewQueued && !previewSubmitted.current) timer = setTimeout(() => { void save(); }, DELAY); };
    acknowledge.current = (sent, result) => {
      const values = unpack(sent);
      if (result.altRemoved) values.delete("altOf");
      snapshot = snapshotOf(values);
      attempted = undefined;
      if (link.current && result.version !== undefined) {
        link.current.version = result.version;
        setField("version", String(result.version));
        if (result.signingView) setField("signingView", result.signingView);
      }
      if (result.error === "draft_conflict" || result.error === "not_found") { snapshot = ""; attempted = sent; }
      else if (!newTopic) { base = baseOf(String(values.get("title") ?? ""), String(values.get("body") ?? "")); form.dataset.draftBase = base; }
      persist();
      setStatus(capture(form) === snapshot ? "saved" : "saving");
    };
    async function save(leaving = false, force = false, round = 0, recovering = false): Promise<AutosavedDraft | null> {
      clearTimeout(timer);
      if (cannotWrite() || previewQueued || (previewSubmitted.current && !force)) return null;
      if (pending) {
        await pending;
        return save(leaving, force, round, recovering);
      }
      const values = new FormData(form);
      const captured = snapshotOf(values);
      if (newTopic && !link.current && !force && baseOf(String(values.get("title") ?? ""), String(values.get("body") ?? "")) === base) { setStatus(""); return null; }
      if (!String(values.get("title") ?? "").trim() && !String(values.get("body") ?? "").trim()) { setStatus(""); return null; }
      if (captured === snapshot && !force && !fork) {
        if (!verified && link.current) {
          try {
            const response = await fetch(`/drafts/autosave?draftId=${link.current.id}`, { credentials: "same-origin", redirect: "manual", cache: "no-store" });
            if (cannotWrite()) return null;
            if (!response.ok) {
              if (response.status === 404 && newTopic) { unlink(); persist(); return save(leaving, true, round); }
              form.dataset.autosaveError = response.status === 401 ? "login_required" : response.status === 404 ? "not_found" : "busy";
              if (response.status === 404) setMissing(true);
              setStatus(response.status === 404 ? "missing" : "failed");
              return null;
            }
            verified = true;
          } catch { if (!cannotWrite()) setStatus("failed"); return null; }
        }
        if (capture(form) !== captured) { schedule(); return null; }
        persist();
        form.dispatchEvent(new CustomEvent("tomola:form-saved", { detail: unpack(captured) }));
        setStatus("saved");
        return lastSaved.current;
      }
      const previous = attempted;
      attempted = captured;
      persist(values, captured);
      const payload = autosaveFields(values);
      payload.set("ownerId", owner);
      if (newTopic) payload.set("newTopic", "1");
      if (link.current) { payload.set("draftId", String(link.current.id)); payload.set("version", String(link.current.version)); }
      if (previous) payload.set("previous", previous);
      if (fork) payload.set("fork", "1");
      if (recovering && recoveryToken) payload.set("recoveryToken", recoveryToken);
      let retryConflict = false;
      let retryForce = false;
      delete form.dataset.autosaveError;
      setStatus("saving");
      pending = (async () => {
        try {
          const body = new URLSearchParams([...payload] as [string, string][]);
          // URLSearchParams serializes to ASCII, including percent-encoded text.
          const response = await fetch(`/drafts/autosave${recovering ? "?newdraft=1" : ""}`, { method: "POST", body, keepalive: leaving && body.toString().length <= KEEPALIVE_BODY_LIMIT, credentials: "same-origin", redirect: "manual", cache: "no-store" });
          if (cannotWrite()) return null;
          if (response.status === 401 || response.type === "opaqueredirect") { form.dataset.autosaveError = "login_required"; throw new Error("Sign in required"); }
          const saved = await response.json() as AutosavedDraft & { error?: string; latest?: AutosavedDraft; previousMatches?: boolean };
          if (cannotWrite()) return null;
          if (!response.ok && previewQueued) {
            form.dataset.autosaveError = saved.error ?? "busy";
            setStatus("failed");
            return null;
          }
          if (saved.error === "draft_conflict" && saved.latest) {
            if (saved.previousMatches) {
              attach(saved.latest);
              snapshot = previous ?? snapshot;
              lastSaved.current = saved.latest;
            }
            else fork = true;
            retryConflict = true;
            persist();
            return null;
          }
          if (!response.ok || !Number.isSafeInteger(saved.id) || !Number.isSafeInteger(saved.version)) {
            form.dataset.autosaveError = saved.error ?? "busy";
            if (response.status === 404) {
              if (newTopic) { unlink(); persist(); retryConflict = true; retryForce = true; return null; }
              verified = false; setMissing(true); setStatus("missing"); return null;
            }
            throw new Error("Save failed");
          }
          fork = false;
          verified = true;
          setMissing(false);
          attach(saved, false);
          lastSaved.current = saved;
          snapshot = captured;
          attempted = undefined;
          if (!newTopic) { base = baseOf(saved.title, saved.body); form.dataset.draftBase = base; }
          persist();
          form.dispatchEvent(new CustomEvent("tomola:form-saved", { detail: unpack(captured) }));
          callback.current?.(saved);
          if (saved.copied) setCopied(true);
          setStatus(capture(form) === snapshot ? "saved" : "saving");
          return saved;
        } catch {
          if (!cannotWrite()) { setStatus("failed"); persist(); }
          return null;
        } finally { pending = undefined; }
      })();
      const saved = await pending;
      if (!cannotWrite() && !previewQueued && retryConflict) {
        if (round < 3) return save(leaving, retryForce, round + 1);
        setStatus("failed");
      }
      if (saved && capture(form) !== snapshot) schedule();
      return saved;
    }
    recoverMissing.current = () => { if (!pending) void save(false, true, 0, true); };
    const changed = () => {
      if (cannotPersist() || form.dataset.draftRecovery === "restoring") return;
      const values = new FormData(form);
      if (newTopic) setUnsavedMaterial(Boolean(values.get("aiMaterial")?.toString().trim()));
      const current = snapshotOf(values);
      if (current === observed) return;
      observed = current;
      previewSubmitted.current = false;
      if (!stopped.current) { persist(values, current); setStatus("saving"); schedule(); }
    };
    const observer = new MutationObserver(changed);
    const online = () => schedule();
    const visibility = () => { if (document.visibilityState === "hidden") void save(true); else if (statusRef.current === "failed") schedule(); };
    const recoveryReady = () => {
      if (record && record.pending !== false && !form.dataset.draftPreserve) {
        // Input events emitted by recovery may precede the React commit of
        // the other controls. Let those settle before replacing the backup.
        recoveryProtected = true;
        queueMicrotask(changed);
      } else persist();
    };
    const flush = (event: Event) => {
      const detail = (event as CustomEvent<AutosaveRequest>).detail;
      const operation = save(detail.leaving, !detail.leaving);
      detail.pending = detail.leaving ? Promise.race([operation, new Promise<null>(resolve => setTimeout(() => resolve(null), 900))]) : operation;
    };
    const dirtiness = (event: Event) => {
      if (cannotPersist()) { (event as CustomEvent<{ dirty: boolean }>).detail.dirty = false; return; }
      const values = new FormData(form);
      if (newTopic && !link.current && baseOf(String(values.get("title") ?? ""), String(values.get("body") ?? "")) === base) { (event as CustomEvent<{ dirty: boolean }>).detail.dirty = false; return; }
      (event as CustomEvent<{ dirty: boolean }>).detail.dirty = snapshot || newTopic && !link.current
        ? comparable(snapshotOf(values)) !== comparable(snapshot || pristine)
        : Boolean(String(values.get("title") ?? "").trim() || String(values.get("body") ?? "").trim());
    };
    const discard = () => { stopped.current = true; clearTimeout(timer); forgetLocal.current(); };
    // The keeper has already installed the opened writing durably. Detach the
    // old server link without removing that newly installed device record.
    const detached = () => { if (newTopic) { stopped.current = true; clearTimeout(timer); unlink(false); } };
    const pause = () => { paused.current = true; clearTimeout(timer); };
    const resume = () => { if (!stopped.current) { paused.current = false; schedule(); } };
    let submitting = false;
    let queued = false;
    const submit = (event: Event) => {
      if (submitting) return;
      clearTimeout(timer);
      const button = (event as SubmitEvent).submitter as HTMLButtonElement | null;
      const isPreview = button?.name === "intent" && button.value === "preview";
      if (!queued) previewSubmitted.current = isPreview;
      if (isPreview && pending && !queued) {
        event.preventDefault();
        event.stopImmediatePropagation();
        queued = previewQueued = true;
        void pending.then(saved => {
          queued = previewQueued = false;
          if (disposed) return;
          previewSubmitted.current = Boolean(saved);
          if (!saved) { setStatus("failed"); return; }
          clearTimeout(timer);
          paused.current = true;
          submitting = true;
          form.requestSubmit(button);
          submitting = false;
        });
        return;
      }
      if (!pending && !queued) { paused.current = true; return; }
      event.preventDefault();
      event.stopImmediatePropagation();
      if (queued) return;
      queued = true;
      void save().finally(() => {
        if (disposed) return;
        paused.current = true;
        submitting = true;
        form.requestSubmit(button);
        submitting = false;
        queued = false;
      });
    };
    form.dataset.autosave = "ready";
    form.addEventListener("input", changed);
    form.addEventListener("change", changed);
    observer.observe(form, { subtree: true, childList: true, attributes: true, attributeFilter: ["value", "checked"] });
    form.addEventListener("submit", submit, true);
    form.addEventListener("tomola:autosave-flush", flush);
    form.addEventListener("tomola:autosave-dirty", dirtiness);
    form.addEventListener("tomola:autosave-resume", resume);
    form.addEventListener("tomola:form-discarded", discard);
    form.addEventListener("tomola:draft-detached", detached);
    form.addEventListener("tomola:draft-recovery-ready", recoveryReady);
    document.addEventListener("visibilitychange", visibility);
    const pagehide = () => { void save(true); };
    window.addEventListener("pagehide", pagehide);
    window.addEventListener("online", online);
    window.addEventListener("tomola:discard-unsaved", pause);
    // A native edit may predate both lazy listeners. Keep it on the device
    // before waiting for the first remote save.
    if (observed !== pristine && observed !== record?.fields) persist(new FormData(form), observed);
    if (newTopic || observed !== snapshot) schedule();
    return () => {
      disposed = true;
      acknowledge.current = null;
      recoverMissing.current = null;
      cancelRestore();
      clearTimeout(timer);
      delete form.dataset.autosave;
      form.removeEventListener("input", changed);
      form.removeEventListener("change", changed);
      observer.disconnect();
      form.removeEventListener("submit", submit, true);
      form.removeEventListener("tomola:autosave-flush", flush);
      form.removeEventListener("tomola:autosave-dirty", dirtiness);
      form.removeEventListener("tomola:autosave-resume", resume);
      form.removeEventListener("tomola:form-discarded", discard);
      form.removeEventListener("tomola:draft-detached", detached);
      form.removeEventListener("tomola:draft-recovery-ready", recoveryReady);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", pagehide);
      window.removeEventListener("online", online);
      window.removeEventListener("tomola:discard-unsaved", pause);
    };
  }, [owner, scope, startTitle, startBody, newTopic, language, recovered, recoveryToken, ownedStore, readLocalDraft, writeLocalDraft, removeLocalDraft]);
  useEffect(() => {
    if (action?.previewFailed) previewSubmitted.current = false;
    if (action?.error === "not_found") { setMissing(true); setStatus("missing"); }
  }, [action]);
  useEffect(() => {
    const form = holder.current?.closest("form");
    if (navigation.state !== "idle") {
      if (form && navigation.formData?.has("body") && navigation.formAction && new URL(navigation.formAction, window.location.href).pathname === new URL(form.action).pathname) submitted.current = snapshotOf(navigation.formData);
    } else if (submitted.current !== null) {
      if (action?.saved) acknowledge.current?.(submitted.current, action);
      submitted.current = null;
    }
  }, [navigation.state, navigation.formData, navigation.formAction, action]);
  useEffect(() => {
    if (navigation.state === "loading" && (navigation.formData?.has("body") || navigation.formData?.get("intent") === "delete") && navigation.location?.pathname !== location.pathname && !/^\/(login|suspended|onboarding)/.test(navigation.location?.pathname ?? "")) {
      stopped.current = true;
      forgetLocal.current();
    }
    if (navigation.state === "idle") paused.current = false;
  }, [navigation.state, navigation.location, navigation.formData, location.pathname, owner, scope, removeLocalDraft]);
  const saveStatus = status === "saving" ? m.draft_autosave_saving() : status === "saved" ? unsavedMaterial ? m.draft_saved() : m.draft_autosave_saved() : "";
  useEffect(() => { onSaveStatus?.(saveStatus); }, [onSaveStatus, saveStatus]);
  const warning = status === "failed" || status === "missing" || copied || localFailed || missing || unsavedMaterial;
  return <p ref={holder} data-draft-autosave={status} className={onSaveStatus && !warning ? "sr-only" : "basis-full ui-help text-muted-foreground"}>
    {!onSaveStatus && <span aria-live="off">{saveStatus}</span>}
    <span aria-live="polite">{status === "failed" ? m.draft_autosave_failed() : status === "missing" ? m.ai_write_gone() : ""}</span>
    <span aria-live="polite">{copied && <> {m.draft_autosave_copied()}</>}</span>
    {unsavedMaterial && <span role="status"> {m.ai_material_unsaved()}</span>}
    {localFailed && <span role="alert"> {m.local_draft_failed()}</span>}
    {!newTopic && recoveryToken && missing && <> <Button type="button" variant="outline" disabled={status === "saving"} onClick={() => recoverMissing.current?.()}>{m.save_draft_as_new()}</Button></>}
  </p>;
}
