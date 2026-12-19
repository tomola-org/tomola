import { publicReading } from "~/lib/public-reading.server";
import { villagesEnabled } from "~/lib/villages-enabled.server";
import type { Village } from "~/lib/villages.server";

export const VILLAGE_EMBED_DEFAULT_LIMIT = 10;

// RSS and embeds share the same public reading scope.
export function publicVillageFeedsEnabled(): boolean {
  return publicReading() && villagesEnabled();
}

// Callers obtain the village through villageBySlug, which only finds public shared villages.
export function activeFeedVillage(village: Village | null): village is Village & { slug: string } {
  return !!village?.slug && village.endedAt === null;
}
