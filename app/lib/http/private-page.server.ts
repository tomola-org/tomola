import type { MiddlewareFunction } from "react-router";
import { isNavigation } from "./navigation.server";
import { isHtml } from "./security-headers.server";

export const privatePageHeaders = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex" };

export const privatePageReferrerMiddleware = (async ({ request }, next) => {
  const response = await next();
  const canOpenDocument = request.method === "GET" || request.method === "HEAD" || isNavigation(request);
  if (canOpenDocument && response instanceof Response && isHtml(response.headers) && response.headers.get("Referrer-Policy") === privatePageHeaders["Referrer-Policy"]) {
    // A no-referrer document sends Origin: null on native form posts.
    // Same-origin preserves Origin while suppressing cross-origin referrers.
    response.headers.set("Referrer-Policy", "same-origin");
  }
  return response;
}) satisfies MiddlewareFunction<Response>;
