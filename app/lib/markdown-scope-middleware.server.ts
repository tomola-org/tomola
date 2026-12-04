import type { MiddlewareFunction } from "react-router";
import { enabledLangs } from "~/lib/enabled-langs.server";
import { getRequestUiLocale, negotiateUiLocale } from "~/lib/http/locale.server";
import { MarkdownBusyError, withMarkdownScope } from "~/lib/markdown-budget.server";
import { initializeSiteMarkdown } from "~/lib/markdown-startup.server";
import { m } from "~/paraglide/messages.js";

// Runs each request in a Markdown scope and answers a busy worker with a retryable 503 in the reader's language.
export const markdownScopeMiddleware: MiddlewareFunction = async (ctx, next) => { await initializeSiteMarkdown(); return withMarkdownScope(ctx.request.method === "GET" || ctx.request.method === "HEAD" ? "read" : "write", undefined, async () => {
  try { return await next(); }
  catch (error) {
    if (error instanceof MarkdownBusyError) {
      const { locale } = negotiateUiLocale(ctx.request, enabledLangs(), getRequestUiLocale(ctx.request));
      throw Response.json({ error: "temporarily_unavailable", message: m.error_unavailable({}, { locale }), retryAfter: "1" }, { status: 503, headers: { "Retry-After": "1" } });
    }
    throw error;
  }
}); };
