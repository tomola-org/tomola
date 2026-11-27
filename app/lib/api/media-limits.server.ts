import type { Db } from "~/lib/db/client.server";
import { MEDIA_LIMITS } from "~/lib/media";
import { peekRateLimit } from "~/lib/rate-limit.server";

export const mediaUploadRules = (userId: string) => [
  { key: `media:member:${userId}`, limit: MEDIA_LIMITS.hourly, windowSeconds: 3600 },
  { key: `media:api:${userId}`, limit: MEDIA_LIMITS.apiHourly, windowSeconds: 3600 },
];

export async function exhaustedMediaUploadLimit(db: Db, rules: ReturnType<typeof mediaUploadRules>) {
  const now = new Date();
  for (const rule of rules) {
    const rate = await peekRateLimit(db, rule, now);
    if (!rate.allowed) return { rule, rate };
  }
}
