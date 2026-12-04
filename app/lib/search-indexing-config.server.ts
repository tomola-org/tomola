import { publicReading } from "~/lib/public-reading.server";

type Env = Record<string, string | undefined>;

export function searchIndexingOrigin(env: Env = process.env): string | null {
  const flag = env.SEARCH_INDEXING?.trim() ?? "";
  if (!flag) return null;
  if (flag !== "1") throw new Error("SEARCH_INDEXING must be 1 or empty (unset)");
  if (!publicReading(env)) throw new Error("SEARCH_INDEXING requires PUBLIC_READING=1");
  if (env.TOMOLA_SITE_STAGE?.trim()) throw new Error("SEARCH_INDEXING requires an empty TOMOLA_SITE_STAGE");
  const base = env.BETTER_AUTH_URL?.trim() ?? "";
  const url = URL.parse(base);
  if (!base.startsWith("https://") || url?.protocol !== "https:") throw new Error("SEARCH_INDEXING requires an https:// BETTER_AUTH_URL");
  return url.origin;
}

export function indexingOriginFor(request: Request, origin = searchIndexingOrigin()): string | null {
  if (!origin || new URL(request.url).origin !== origin) return null;
  const host = request.headers.get("host")?.toLowerCase();
  const official = new URL(origin);
  return host === undefined || host === official.host || (!official.port && host === `${official.host}:443`) ? origin : null;
}
