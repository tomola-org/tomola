// Browser/server-shared query validation, also used for UI input cap. Server search is app/lib/search.server.ts.

// Query character cap in code points; query embeddings incur cost.
export const MAX_QUERY_LENGTH = 500;

export type QueryCheck = { ok: true; query: string } | { ok: false; error: "empty" | "too_long" | "invalid" };

// Trim and collapse whitespace; reject invalid, empty and over-limit queries.
export function checkQuery(raw: string | null | undefined): QueryCheck {
  const query = (raw ?? "").replace(/\s+/g, " ").trim();
  if (query === "") return { ok: false, error: "empty" };
  // PostgreSQL text cannot contain NUL or unpaired UTF-16 surrogates.
  if (query.includes("\0") || /[\uD800-\uDFFF]/u.test(query)) return { ok: false, error: "invalid" };
  if ([...query].length > MAX_QUERY_LENGTH) return { ok: false, error: "too_long" };
  return { ok: true, query };
}
