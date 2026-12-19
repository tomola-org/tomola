import source from "~/content/village-blog.md?raw";
import { FEED_ITEMS } from "~/lib/feeds.server";
import { siteUrl } from "~/lib/md/urls.server";
import { villageEmbedCode } from "~/lib/village-embed";
import { VILLAGE_EMBED_DEFAULT_LIMIT } from "~/lib/village-feeds.server";

export function villageBlogGuide(): string {
  return source
    .replaceAll("{{site}}", siteUrl(""))
    .replace("{{iframe}}", villageEmbedCode(siteUrl("/v/your-village/embed"), "Recent village topics"))
    .replace("{{maxLimit}}", String(FEED_ITEMS))
    .replace("{{defaultLimit}}", String(VILLAGE_EMBED_DEFAULT_LIMIT));
}
