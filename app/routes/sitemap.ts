import type { Route } from "./+types/sitemap";
import { notFound, publicResponse } from "~/lib/api/http.server";
import { getDb } from "~/lib/db/client.server";
import { parsePageParam } from "~/lib/pagination";
import { indexingOriginFor } from "~/lib/search-indexing-config.server";
import { buildSitemap } from "~/lib/sitemap.server";

export async function loader({ request }: Route.LoaderArgs) {
  const origin = indexingOriginFor(request);
  if (!origin) return notFound(request, "text");
  const params = new URL(request.url).searchParams;
  const cursor = params.get("after");
  const after = cursor === null ? null : Number(cursor);
  if (cursor !== null && (!/^(0|[1-9]\d*)$/.test(cursor) || !Number.isSafeInteger(after))) return notFound(request, "text");
  const afterVillage = params.get("afterVillage");
  if (afterVillage !== null && (after !== 0 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(afterVillage))) return notFound(request, "text");
  const afterPage = params.get("afterPage");
  const page = parsePageParam(afterPage);
  if (page === null || (afterPage !== null && !after)) return notFound(request, "text");
  const xml = await buildSitemap(await getDb(), origin, afterPage !== null && after ? { topic: after, page } : afterVillage ?? after);
  return xml === null ? notFound(request, "text") : publicResponse(request, xml, "application/xml; charset=utf-8", 60);
}
