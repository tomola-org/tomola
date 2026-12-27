import { createContext, type MiddlewareFunction, type RouterContextProvider } from "react-router";

const NAME = "tomola.logged-out";
export function hasLogoutNotice(request: Request): boolean {
  return (request.headers.get("cookie") ?? "").split(";").some(cookie => cookie.trim() === `${NAME}=1`);
}
export function logoutNoticeCookie(request: Request, show: boolean): string {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `${NAME}=${show ? "1" : ""}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${show ? 60 : 0}${secure}`;
}

const givenToPage = createContext(false);

// For the root loader, whose data tells the page to clear unsent writing from the device.
export function takeLogoutNotice(request: Request, context: Pick<RouterContextProvider, "set">): boolean {
  if (!hasLogoutNotice(request)) return false;
  context.set(givenToPage, true);
  return true;
}

// Consume the flash on the document or client-router response that gives it to the page, even when a child
// route provides its own headers. Path=/ also covers the router’s /login.data request.
// The page being left may still be polling: a response without the root data, or a redirect, must not use the flash up before the next page gets it.
export const logoutNoticeMiddleware: MiddlewareFunction = async ({ request, context }, next) => {
  const response = await next();
  if (request.method === "GET" && response instanceof Response && response.ok && context.get(givenToPage)) {
    const headers = new Headers(response.headers);
    headers.append("Set-Cookie", logoutNoticeCookie(request, false));
    headers.set("Cache-Control", "no-store");
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }
  return response;
};
