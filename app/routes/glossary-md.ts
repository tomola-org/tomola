import type { Route } from "./+types/glossary-md";
import { errorResponse, guarded, memberResponse, methodNotAllowed, notFound } from "~/lib/api/http.server";
import { authenticatePageRead } from "~/lib/api/page-read-auth.server";
import { NO_SCOPE } from "~/lib/roles.server";
import { enabledLangs, isEnabledLang } from "~/lib/enabled-langs.server";
import { buildGlossaryMarkdown } from "~/lib/md/glossary.server";
import { parsePageParam } from "~/lib/pagination";

// Public reading covers /glossary.md. The .txt alias and deleted entries still require credentials.
export async function loader({ request }: Route.LoaderArgs) {
  if (request.method !== "GET" && request.method !== "HEAD") return methodNotAllowed(request, "text", "GET, HEAD");
  return guarded(request, "text", "md-glossary", async () => {
    const url = new URL(request.url);
    const authed = await authenticatePageRead(request, url.pathname === "/glossary.md");
    if (!authed.ok) return authed.response;
    const { auth } = authed;
    const params = url.searchParams;
    const page = parsePageParam(params.get("page"));
    if (page === null) return notFound(request, "text");
    const to = params.get("to");
    const from = params.get("from");
    for (const [name, value] of [["to", to], ["from", from]] as const) {
      if (value !== null && !isEnabledLang(value)) return errorResponse(request, "text", 400, "invalid_lang", `?${name}= must be one of the languages of this site: ${enabledLangs().join(", ")}.`);
    }
    const viewer = auth.profile ? { userId: auth.userId, scope: NO_SCOPE } : null;
    const markdown = await buildGlossaryMarkdown(auth.db, viewer, {
      from: isEnabledLang(from) ? from : null,
      to: isEnabledLang(to) ? to : null,
      deleted: params.get("deleted") === "1",
      page,
      k: auth.carryK,
    });
    return memberResponse(request, markdown, { rate: auth.rate });
  });
}
