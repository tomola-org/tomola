import { createHmac, timingSafeEqual } from "node:crypto";
import { authSecret } from "./auth/secret.server";
import type { ReadingSource } from "./reading-sources.server";
import type { SourceLang } from "./languages";

export type ReadingDisplay = { sourceLang: SourceLang; readLang: SourceLang; isTranslated: boolean };
type ReadingMark = ReadingDisplay & { topicId: number; exp: number };

const lifetime = 15 * 60_000;
const mac = (text: string) => createHmac("sha256", authSecret()).update(`topic-reading:${text}`).digest();

export function signReadingMark(topicId: number, display: ReadingDisplay, now = Date.now()): string {
  const payload: ReadingMark = { topicId, ...display, exp: now + lifetime };
  const text = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${text}.${mac(text).toString("base64url")}`;
}

export function readReadingMark(topicId: number, mark: string, now = Date.now()): ReadingDisplay | null {
  const [text, signature, extra] = mark.split(".");
  if (!text || !signature || extra !== undefined || mark.length > 512) return null;
  const supplied = Buffer.from(signature, "base64url");
  const expected = mac(text);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return null;

  // Only this server's signed payload is decoded.
  const payload: ReadingMark = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
  return payload.topicId === topicId && payload.exp > now ? payload : null;
}

export type ReadingBucket = { day: string; isTranslated: boolean };

// Identical for all readers of the same bucket. A late report must still
// update the original UTC day and rendition after midnight or an edit.
export function signReadingEnd(topicId: number, bucket: ReadingBucket): string {
  const value = `${bucket.day}.${bucket.isTranslated ? 1 : 0}`;
  return `${value}.${mac(`end:${topicId}:${value}`).toString("base64url")}`;
}

export function readReadingEnd(topicId: number, mark: string): ReadingBucket | null {
  const [day, translated, signature, extra] = mark.split(".");
  if (!day || !signature || extra !== undefined) return null;
  const supplied = Buffer.from(signature, "base64url");
  const expected = mac(`end:${topicId}:${day}.${translated}`);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected)
    ? { day, isTranslated: translated === "1" } : null;
}

// Use the languages actually stored by the open, even if the enabled set changes.
export type OpenBucket = ReadingBucket & { sourceLang: SourceLang; readLang: SourceLang; source: ReadingSource };

export function signReadingConfirmation(topicId: number, bucket: OpenBucket): string {
  const text = Buffer.from(JSON.stringify(bucket)).toString("base64url");
  return `${text}.${mac(`confirm:${topicId}:${text}`).toString("base64url")}`;
}

export function readReadingConfirmation(topicId: number, mark: string): OpenBucket | null {
  const [text, signature, extra] = mark.split(".");
  if (!text || !signature || extra !== undefined || mark.length > 512) return null;
  const supplied = Buffer.from(signature, "utf8");
  const expected = Buffer.from(mac(`confirm:${topicId}:${text}`).toString("base64url"));
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return null;
  return JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
}
