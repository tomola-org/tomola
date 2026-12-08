import { getAuth } from "~/lib/auth/auth.server";
import { getDb, type Db } from "~/lib/db/client.server";
import { redactCredentialTokens, safeErrorText } from "~/lib/error-text.server";
import { siteOrigin } from "~/lib/http/csrf.server";
import { bearerToken, withMcpAuth } from "~/lib/mcp/auth.server";
import { MediaError, parseMediaPath } from "~/lib/media";
import { processUploadedMedia, withReceiveSlot } from "~/lib/media-processing.server";
import { putMedia, putUploadedMedia } from "~/lib/media-store.server";
import { getWriter } from "~/lib/members.server";
import { hitIpLimit, hitRateLimit, rateLimitHeaders } from "~/lib/rate-limit.server";
import { errorResponse, memberResponse } from "./http.server";
import { checkApiMediaHeaders, readApiMedia } from "./media-body.server";
import { exhaustedMediaUploadLimit, mediaUploadRules } from "./media-limits.server";
import { consumeMediaUploadTicket, findMediaUploadTicket, MEDIA_TICKET_PREFIX, verifyTicketIssuer } from "./media-tickets.server";

const fail = (request: Request, status: number, code: string, message: string, headers: Record<string, string> = {}) => errorResponse(request, "json", status, code, message, headers);
const writingUnavailable = (request: Request) => fail(request, 403, "forbidden", "Writing is unavailable for this account. Review your account in the browser.");
const invalidTicket = (request: Request) => fail(request, 401, "invalid_upload_ticket",
  "Get a new ticket with tomola_media_upload_prepare. If requesting a new ticket fails, reconnect.", { "WWW-Authenticate": "Bearer" });

async function receiveAndSaveMedia(db: Db, request: Request, userId: string, beforeReceive?: () => Promise<Response | undefined>) {
  const rules = mediaUploadRules(userId);
  const limited = (rate: Awaited<ReturnType<typeof hitRateLimit>>) => fail(request, 429, "rate", "Too many image uploads. Try again after the rate window resets.", rateLimitHeaders(rate));
  // A direct upload keeps its existing charge for a refusal at the rate gate.
  const exhausted = await exhaustedMediaUploadLimit(db, rules);
  if (exhausted) return limited(beforeReceive ? exhausted.rate : await hitRateLimit(db, exhausted.rule));
  if (beforeReceive) checkApiMediaHeaders(request);
  const received = await withReceiveSlot(userId, async () => {
    const refusal = await beforeReceive?.();
    if (refusal) return { response: refusal } as const;
    try { return { bytes: await readApiMedia(request) } as const; }
    catch (error) { return { error } as const; }
  });
  if (received.response) return received.response;
  let image: Awaited<ReturnType<typeof processUploadedMedia>> | undefined, processingError: unknown;
  try {
    if ("error" in received) throw received.error;
    image = await processUploadedMedia(received.bytes);
  } catch (error) {
    if (error instanceof MediaError && error.status === 503) throw error;
    processingError = error;
  }
  // Match browser accounting: a motion/still pair costs two, and failed
  // attempts cost one. Decoder/receive admission failures are uncharged.
  const rates = await db.transaction(async tx => {
    const results = [];
    for (const rule of rules) results.push(await hitRateLimit(tx, { ...rule, cost: image?.poster ? 2 : 1 }));
    return results;
  });
  const denied = rates.find(rate => !rate.allowed);
  if (denied) return limited(denied);
  if (processingError) throw processingError;
  if (!image) throw new MediaError("generic");
  const saved = image.poster ? await putUploadedMedia(db, userId, image) : await putMedia(db, userId, image);
  const parsed = parseMediaPath(saved.url)!;
  const posterUrl = "posterUrl" in saved && typeof saved.posterUrl === "string" ? saved.posterUrl : undefined;
  const poster = posterUrl ? parseMediaPath(posterUrl)! : null;
  const result = {
    mediaId: parsed.id, ...saved,
    ...(poster ? { posterWidth: poster.width, posterHeight: poster.height } : {}),
    markdown: poster ? `[![Describe the image](${posterUrl})](${saved.url})` : `![Describe the image](${saved.url})`,
  };
  return memberResponse(request, JSON.stringify(result), { format: "json", status: 201, rate: rates[1] });
}

async function uploadWithTicket(db: Db, request: Request, raw: string) {
  const ticket = await findMediaUploadTicket(db, raw);
  if (!ticket) return invalidTicket(request);
  const checkIssuer = async () => {
    const result = await verifyTicketIssuer(db, ticket);
    if (result === "unauthorized") return invalidTicket(request);
    if (result === "forbidden") return writingUnavailable(request);
  };
  const refusal = await checkIssuer();
  if (refusal) return refusal;
  return receiveAndSaveMedia(db, request, ticket.userId, async () => {
    const refusal = await checkIssuer();
    if (refusal) return refusal;
    if (!request.body || /^0+$/.test(request.headers.get("content-length") ?? "")) {
      return fail(request, 400, "generic", "Send an image in the request body.");
    }
    if (!await consumeMediaUploadTicket(db, ticket.tokenHash)) return invalidTicket(request);
  });
}

export async function handleMediaUpload(request: Request, opts: { db?: Db } = {}): Promise<Response> {
  if (request.method !== "POST") return fail(request, 405, "generic", "Use POST.", { Allow: "POST" });
  const raw = bearerToken(request);
  try {
    const db = opts.db ?? await getDb();
    const ticket = raw?.startsWith(MEDIA_TICKET_PREFIX) ? raw : undefined;
    const response = ticket ? await uploadWithTicket(db, request, ticket)
      : await withMcpAuth(request, { db, auth: await getAuth(), baseURL: siteOrigin() }, async principal => {
        if (!principal.scopes.has("media")) return fail(request, 403, "forbidden", "The upload images permission is required.");
        if (!(await getWriter(db, principal.userId)).ok) return writingUnavailable(request);
        return receiveAndSaveMedia(db, request, principal.userId);
      });
    if (response.status === 401) {
      const rate = await hitIpLimit(db, request, "anon");
      if (rate && !rate.allowed) return fail(request, 429, "rate", "Too many requests without valid credentials. Try again after the rate window resets.", rateLimitHeaders(rate));
      if (ticket) return response;
      return fail(request, 401, "unauthorized", "Send a valid Bearer token. Cookies and URL tokens are not accepted.", { "WWW-Authenticate": response.headers.get("www-authenticate") ?? "Bearer" });
    }
    return response;
  } catch (error) {
    if (!(error instanceof MediaError)) {
      const detail = safeErrorText(error);
      const redacted = raw && raw.length >= 16 ? detail.replaceAll(raw, "[credential removed]") : detail;
      console.error("[media-api] unexpected error for POST /api/media:", redactCredentialTokens(redacted));
    }
    const failure = error instanceof MediaError ? error : new MediaError("generic", 500);
    const busy = failure.status === 503;
    return fail(request, failure.status, busy ? "busy" : failure.code, busy ? "Image processing is busy. Try again shortly." : `Image upload failed: ${failure.code}.`, busy ? { "Retry-After": "1" } : {});
  }
}
