import { createContext, redirect, type MiddlewareFunction, type RouterContextProvider } from "react-router";
import { indexingOriginFor, searchIndexingOrigin } from "./search-indexing-config.server";
import type { SearchIndexing } from "./search-indexing";

export type IndexableVersion = { lang: string; lastmod?: Date };

export function indexablePage(origin: string, path: string, lang: string | null, versions?: readonly IndexableVersion[], shownLang = lang): SearchIndexing | null {
  const separator = path.includes("?") ? "&" : "?";
  const url = (lang: string | null) => `${origin}${path}${lang === null ? "" : `${separator}lang=${encodeURIComponent(lang)}`}`;
  if (lang !== null && lang !== shownLang) return null;
  if (versions && (versions.length === 0 || (shownLang !== null && !versions.some(version => version.lang === shownLang)))) return null;
  return {
    canonical: url(lang),
    alternates: versions ? [...versions.map(({ lang }) => ({ lang, href: url(lang) })), { lang: "x-default", href: url(null) }] : [],
  };
}

const documentIndexing = createContext<SearchIndexing | null>(null);

export function setDocumentIndexing(context: Pick<RouterContextProvider, "set">, indexing: SearchIndexing | null) {
  context.set(documentIndexing, indexing);
  return indexing;
}

// Route loaders supply the same decision that they send to the document meta.
// Deny indexing by default, including errors and routes without an indexing decision.
export const searchIndexingMiddleware: MiddlewareFunction = async ({ request, context }, next) => {
  const response = await next();
  const origin = searchIndexingOrigin();
  if (!origin || !(response instanceof Response)) return response;
  const sameOrigin = indexingOriginFor(request, origin) !== null;
  const html = response.headers.get("Content-Type")?.startsWith("text/html");
  if (sameOrigin && !html) return response;
  const headers = new Headers(response.headers);
  if (sameOrigin && response.ok && context.get(documentIndexing)) headers.delete("X-Robots-Tag");
  else headers.set("X-Robots-Tag", "noindex");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
};

// Accept spelling variants of a known language without guessing the language of an unknown tag.
export function normalizeIndexLanguage(url: URL, languages: readonly string[], path: string) {
  const values = url.searchParams.getAll("lang");
  if (values.length === 0) return;
  const first = values[0];
  const canonical = first === "" ? null : languages.find(lang => lang.toLowerCase() === first.toLowerCase().replaceAll("_", "-")) ?? first;
  if (values.length === 1 && canonical === first) return;
  if (canonical === null) url.searchParams.delete("lang");
  else url.searchParams.set("lang", canonical);
  throw redirect(`${path}${url.search}`, { status: 301, headers: { "Cache-Control": "private", "X-Robots-Tag": "noindex" } });
}
