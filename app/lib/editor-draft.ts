import { useEffect, useState } from "react";
import { draftStoreForOwner, localDraftKey, localDraftStore, pendingDraftPrefix, readLocalDraft, type DraftStore } from "./local-draft";

function pendingEditors(prefix: string) {
  const editors = new Set<string>();
  try {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(prefix)) continue;
      const id = /~pending:([\da-f-]+)$/.exec(key)?.[1];
      if (id) editors.add(id);
    }
  } catch { /* A failed write will be reported by the editor. */ }
  return [...editors];
}

// The original slot has an empty suffix. Each concurrent editor gets an
// independent slot, shared across reply targets within the same thread.
function editorStore(editor: string, available: string[], locked: boolean): DraftStore {
  const slots = new Map<string, string>();
  const choices = new Map<string, string>();
  const slot = (key: string) => {
    if (key.includes("~")) return choices.get(key) ?? key;
    const chosen = slots.get(key);
    if (chosen) return chosen;
    const pending = pendingDraftPrefix(key);
    const records = available.map(id => id ? pending + id : key)
      .map(name => ({ name, record: readLocalDraft(name) }))
      .filter(item => item.record && item.record.pending !== false)
      .sort((a, b) => b.record!.savedAt - a.record!.savedAt);
    // Without locks we can offer previous writing, but must not silently
    // resume another live editor or write to its storage slot.
    const current = locked ? records.shift()?.name ?? (available.includes("") ? key : pending + editor) : pending + editor;
    for (const { name } of records) choices.set(name === key ? pending + "legacy" : name, name);
    slots.set(key, current);
    return current;
  };
  return {
    keys: () => [...choices.keys()],
    read: key => localDraftStore.read(slot(key)),
    write: (key, value) => {
      const name = slot(key);
      // An acknowledged save needs no second device copy.
      if (name.includes("~pending:") && value.pending === false) { localDraftStore.remove(name); return true; }
      return localDraftStore.write(name, key.includes("~") ? value : { ...value, editor });
    },
    remove: key => localDraftStore.remove(slot(key)),
  };
}

export function useEditorDraftStore(owner: string, scope: string, supplied?: DraftStore) {
  const prefix = localDraftKey(owner, scope);
  const [ready, setReady] = useState<{ prefix: string; store: DraftStore }>();
  useEffect(() => {
    if (supplied) return;
    const editor = crypto.randomUUID();
    const generation = draftStoreForOwner(owner, localDraftStore);
    let closed = false;
    let release!: () => void;
    const done = new Promise<void>(resolve => { release = resolve; });
    const candidates = ["", ...pendingEditors(prefix)];
    const start = (slots: string[], locked: boolean) => {
      if (!closed && generation.active()) setReady({ prefix, store: editorStore(editor, slots, locked) });
    };
    // A tab may close without firing pagehide. The browser still releases
    // its locks. Lease offered copies too, so an open/discard action cannot
    // affect a record another tab just resumed.
    const acquire = (id: string) => new Promise<boolean>((resolve, reject) => {
      const name = id ? pendingDraftPrefix(prefix) + id : prefix;
      void navigator.locks.request(name, { ifAvailable: true }, lock => {
        resolve(Boolean(lock));
        if (lock) return done;
      }).catch(reject);
    });
    const fallback = () => start(candidates, false);
    void Promise.all([...candidates, editor].map(acquire)).then(held => {
      start(candidates.filter((_, i) => held[i]), true);
    }, fallback);
    return () => { closed = true; release(); };
  }, [prefix, owner, supplied]);
  return supplied ?? (ready?.prefix === prefix ? ready.store : undefined);
}
