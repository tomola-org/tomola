import { draftWriter, localDraftKey, olderLocalDraftKey, orBlank, pendingDraftPrefix, readLocalDraft, writeLocalDraft, removeLocalDraft, type DraftStore, type LocalDraft } from "./local-draft";
import { sameDraft } from "./set-aside-drafts";

let firstEntry = true;

function undelivered(record: LocalDraft): boolean {
  if (record.pending !== undefined) return record.pending;
  if (!record.server?.snapshot) return true;
  if (record.server.attempted && record.server.attempted !== record.server.snapshot) return true;
  try {
    const fields = new Map(JSON.parse(record.server.snapshot) as [string, string][]);
    return orBlank(record.title) !== (fields.get("title") ?? "") || record.body !== (fields.get("body") ?? "");
  } catch { return true; }
}

// Each history entry has its own device backup while unsent. The tab copy
// also keeps acknowledged saves for reload and back navigation.
export function newPostDraftStore(owner: string, scope: string): DraftStore & { remember(): void } {
  const arrival = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
  // An explicit visit to the same URL may retain history.state. Only reloads
  // and history traversal resume that document's editor; client-side history
  // entries already carry their own identity.
  const freshDocument = firstEntry && arrival?.type === "navigate" && arrival.name.split("#")[0] === window.location.href.split("#")[0];
  firstEntry = false;
  const remembered = !freshDocument && window.history.state?.draftEditorId;
  const editor = typeof remembered === "string" ? remembered : crypto.randomUUID();
  const remember = () => { try { window.history.replaceState({ ...window.history.state, draftEditorId: editor }, ""); } catch { /* The live form still keeps its link. */ } };
  // Initialization can run twice before another effect commits. Publish the
  // new identity now so both initializations select the same empty editor.
  remember();
  const key = localDraftKey(owner, scope);
  const pending = pendingDraftPrefix(key);
  const deviceKey = `${pending}${editor}`;
  const tabKey = (name: string) => `${name}:${editor}`;
  let storage: Storage | undefined;
  try { storage = sessionStorage; } catch { /* Storage is optional. */ }
  const memory = new Map<string, LocalDraft>();
  // Set-aside records belong to the member and screen, across editors. Keep
  // them durable and read legacy slots live, rather than caching a tab copy.
  const aside = (name: string) => name.startsWith(olderLocalDraftKey(key)) || name.startsWith(pending);
  const read = (name: string) => aside(name) ? readLocalDraft(name) ?? (storage ? readLocalDraft(name, storage) : null) : memory.get(name) ?? (storage ? readLocalDraft(tabKey(name), storage) : null);
  const write = (name: string, value: LocalDraft, backedUp = false, put = draftWriter(value)) => {
    memory.set(name, value);
    if (!storage) return false;
    if (put(tabKey(name), storage)) return true;
    // A failed replacement leaves the old tab value intact. Do not restore
    // that value over a newer device copy or acknowledged server save.
    if (backedUp) removeLocalDraft(tabKey(name), storage);
    return false;
  };
  // Offer other pending records through the existing set-aside controls.
  // Only consider slots present on arrival, not other tabs' later keystrokes.
  const others = new Set<string>();
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const name = localStorage.key(i);
      if (name?.startsWith(pending) && name !== deviceKey) others.add(name);
    }
  } catch { /* The tab and legacy copies may still be available. */ }
  const legacy = readLocalDraft(key);
  const current = read(key);
  const device = readLocalDraft(deviceKey);
  let source: { name: string; record: LocalDraft } | undefined;
  const releaseSource = () => {
    if (source && sameDraft(readLocalDraft(source.name), source.record)) removeLocalDraft(source.name);
    source = undefined;
  };
  if (!current || legacy?.editor === editor || device && device.savedAt > current.savedAt) {
    let backup = current && (!device || current.savedAt >= device.savedAt) ? current : device;
    if (legacy && undelivered(legacy) && (!backup || legacy.editor === editor)) {
      source = { name: key, record: legacy };
      if (!backup || legacy.savedAt > backup.savedAt) backup = legacy;
    }
    if (!backup) {
      for (const name of others) {
        const record = readLocalDraft(name);
        if (record && (!source || record.savedAt > source.record.savedAt)) source = { name, record };
      }
      if (source) {
        others.delete(source.name);
        backup = source.record;
      }
    }
    if (backup) {
      const recovered = { ...backup, editor };
      // A full device must not turn recovery into a tab-only copy.
      const put = draftWriter(recovered);
      const copied = source && (!undelivered(recovered) || put(deviceKey));
      write(key, recovered, Boolean(copied || backup === device), put);
      if (copied) releaseSource();
    }
  }
  return {
    remember,
    read,
    // Earlier versions also kept single-slot set-asides in history entries.
    // Their exact session keys are now independently addressable, too.
    keys() {
      const keys = [...others];
      try {
        for (let i = 0; storage && i < storage.length; i++) {
          const name = storage.key(i);
          if (name?.startsWith(`${olderLocalDraftKey(key)}:`)) keys.push(name);
        }
      } catch { /* Keep the device records. */ }
      return keys;
    },
    // Opening a set-aside consumes its source only after the device backup,
    // rather than merely the tab copy, is confirmed. It is now unsent writing.
    writeDurable(name, value) {
      const record = { ...value, pending: true, editor };
      const put = draftWriter(record);
      if (name !== key || !put(deviceKey)) return false;
      releaseSource();
      write(name, record, true, put);
      return true;
    },
    write(name, value) {
      if (aside(name)) return writeLocalDraft(name, value);
      const before = read(name);
      const same = name === key && before?.base === value.base && before?.server?.id === value.server?.id && before?.server?.version === value.server?.version ? before : null;
      const record = { ...same, ...value, editor };
      if (value.pending === undefined && same && (same.body !== value.body || orBlank(same.title) !== orBlank(value.title))) record.pending = true;
      if (name !== key) return write(name, record);
      if (undelivered(record) && (record.body.trim() || orBlank(record.title).trim())) {
        const put = draftWriter(record);
        const durable = put(deviceKey);
        write(name, record, durable, put);
        if (durable) releaseSource();
        return durable;
      }
      removeLocalDraft(deviceKey);
      releaseSource();
      return write(name, record, true);
    },
    remove(name) {
      if (aside(name)) {
        const saved = readLocalDraft(name), tab = storage ? readLocalDraft(name, storage) : null;
        removeLocalDraft(name);
        if (storage && tab && (!saved || sameDraft(saved, tab))) removeLocalDraft(name, storage);
        return;
      }
      memory.delete(name);
      if (storage) removeLocalDraft(tabKey(name), storage);
      if (name === key) {
        removeLocalDraft(deviceKey);
        releaseSource();
      }
    },
  };
}
