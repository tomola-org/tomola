export type SearchIndexing = {
  canonical: string;
  alternates: { lang: string; href: string }[];
};

export function indexingMeta(indexing: SearchIndexing | null | undefined, fallback: { name: string; content: string }[]) {
  if (!indexing) return fallback;
  return [
    { tagName: "link" as const, rel: "canonical", href: indexing.canonical },
    ...indexing.alternates.map(({ lang, href }) => ({ tagName: "link" as const, rel: "alternate", hrefLang: lang, href })),
  ];
}
