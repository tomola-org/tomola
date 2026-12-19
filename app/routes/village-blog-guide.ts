import type { MiddlewareFunction } from "react-router";
import type { Route } from "./+types/village-blog-guide";
import { GUIDE_CONTENT_TYPE } from "~/lib/api/guides.server";
import { methodNotAllowed, notFound, publicResponse } from "~/lib/api/http.server";
import { villageBlogGuide } from "~/lib/api/village-blog-guide.server";
import { publicVillageFeedsEnabled } from "~/lib/village-feeds.server";

const isRead = (request: Request) => request.method === "GET" || request.method === "HEAD";

export const middleware: MiddlewareFunction[] = [({ request }, next) =>
  isRead(request) ? next() : methodNotAllowed(request, "text", "GET, HEAD")];

export function loader({ request }: Route.LoaderArgs) {
  if (!isRead(request)) return methodNotAllowed(request, "text", "GET, HEAD");
  if (!publicVillageFeedsEnabled()) return notFound(request, "text");
  return publicResponse(request, villageBlogGuide(), GUIDE_CONTENT_TYPE);
}
