import { WIDE_RANGES } from "./east-asian-width.generated";

export type BodyKind = "topic" | "reply";
export const MAX_TOPIC_BODY_LENGTH = 100_000;
export const MAX_REPLY_BODY_LENGTH = 50_000;
export const MAX_BODY_BYTES = 256 * 1024;
// Translations may expand beyond the source limit. Bound manual corrections
// separately by bytes. Even sixfold form expansion (LF to CRLF plus percent
// encoding) leaves 128 KiB for other fields under the 2 MiB request limit.
export const MAX_TRANSLATION_BODY_BYTES = 320 * 1024;

// Most text is in the Basic Multilingual Plane. Index those widths once
// so a live counter does not search the range table per character per edit.
const wideBmp = new Uint8Array(0x10000);
for (const [start, end] of WIDE_RANGES) {
  if (start >= wideBmp.length) break;
  wideBmp.fill(1, start, end + 1);
}

function wide(point: number): boolean {
  if (point < wideBmp.length) return wideBmp[point] === 1;
  let low = 0, high = WIDE_RANGES.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const [start, end] = WIDE_RANGES[mid];
    if (point < start) high = mid - 1;
    else if (point > end) low = mid + 1;
    else return true;
  }
  return false;
}

// Normalize only for counting; preserve the author's submitted source on save.
export function topicBodyLength(body: string): number {
  let length = 0;
  for (const char of body.normalize("NFC")) length += wide(char.codePointAt(0)!) ? 2 : 1;
  return length;
}

export const bodyLength = (body: string, kind: BodyKind): number => kind === "topic" ? topicBodyLength(body) : body.length;
export const bodyLimit = (kind: BodyKind): number => kind === "topic" ? MAX_TOPIC_BODY_LENGTH : MAX_REPLY_BODY_LENGTH;
// One UTF-16 code unit takes at most three bytes in UTF-8.
export const withinBodyBytes = (body: string): boolean =>
  body.length * 3 <= MAX_BODY_BYTES || new TextEncoder().encode(body).byteLength <= MAX_BODY_BYTES;
export const bodyWithinLimits = (body: string, kind: BodyKind): boolean =>
  withinBodyBytes(body) && bodyLength(body, kind) <= bodyLimit(kind);
