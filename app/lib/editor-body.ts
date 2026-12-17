import { bodyLength, bodyLimit, MAX_BODY_BYTES, type BodyKind } from "./body-length";
import { bodyLimitMessage } from "./entry-error-message";
import { possiblePastedBodies } from "./pasted-body";

function measure(value: string, kind: BodyKind) {
  const length = bodyLength(value, kind);
  const bytesOver = new TextEncoder().encode(value).byteLength > MAX_BODY_BYTES;
  return { kind, length, bytesOver, valid: !bytesOver && length <= bodyLimit(kind) };
}

export function measureEditorBody(value: string, kind: BodyKind, pasteFrontmatter: boolean) {
  const full = measure(value, kind);
  if (full.valid || !pasteFrontmatter) return full;
  // Only the server can tell whether the header is entry metadata or prose.
  // When the outcome depends on it, defer the decision and the remaining count.
  const [, candidate] = possiblePastedBodies(value);
  if (candidate === undefined) return full;
  const body = measure(candidate, kind);
  return body.valid ? { ...body, length: null } : body;
}

// The visual editor, its fallback and the counter see the same input event.
// Keep just the latest measurement for as long as the textarea is alive.
const latest = new WeakMap<HTMLTextAreaElement, {
  value: string; paste: boolean; result: ReturnType<typeof measureEditorBody>;
}>();

export function validateEditorBody(body: HTMLTextAreaElement) {
  const value = body.value;
  const kind = body.dataset.bodyKind === "reply" ? "reply" : "topic";
  const paste = body.dataset.pasteFrontmatter === kind;
  let cached = latest.get(body);
  if (!cached || cached.value !== value || cached.result.kind !== kind || cached.paste !== paste) {
    cached = { value, paste, result: measureEditorBody(value, kind, paste) };
    latest.set(body, cached);
  }
  const { valid, bytesOver, length } = cached.result;
  body.setCustomValidity(valid ? "" : bodyLimitMessage(kind, bytesOver && length !== null && length <= bodyLimit(kind)));
  return cached.result;
}
