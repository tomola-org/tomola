import type { MiddlewareFunction } from "react-router";

export const privateQuestionCacheMiddleware: MiddlewareFunction<Response> = async (_context, next) => {
  const response = await next();
  if (!(response instanceof Response)) return response;
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "private, no-store");
  headers.set("X-Robots-Tag", "noindex");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
};
