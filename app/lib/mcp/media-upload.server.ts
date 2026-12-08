import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { exhaustedMediaUploadLimit, mediaUploadRules } from "~/lib/api/media-limits.server";
import { issueMediaUploadTicket } from "~/lib/api/media-tickets.server";
import type { Db } from "~/lib/db/client.server";
import { redactCredentialTokens, safeErrorText } from "~/lib/error-text.server";
import { siteUrl } from "~/lib/md/urls.server";
import { MEDIA_LIMITS, MediaError } from "~/lib/media";
import { checkMediaStorage } from "~/lib/media-store.server";
import { getWriter } from "~/lib/members.server";
import { hitRateLimit } from "~/lib/rate-limit.server";
import type { McpPrincipal } from "./auth.server";
import { mcpText, MCP_CONTENT_WARNING } from "./output.server";

const tokenPermission = "Create a new draft token with Upload images enabled.";
const failure = (message: string) => ({ ...mcpText(message, "error"), isError: true });

export function registerMediaUploadTool(server: McpServer, db: Db, principal: McpPrincipal) {
  const { userId, credential } = principal;
  server.registerTool("tomola_media_upload_prepare", {
    description: "Issue a short-lived, single-use ticket to upload one local image. Use this tool if you can read the image bytes and send an HTTP POST yourself. Otherwise ask the member to add the image on the draft screen. Send authorization only as the Authorization header to uploadUrl. Keep it out of URLs, drafts and posts. Uploads use account storage and upload allowances without publishing anything. A ticket does not reserve capacity." + MCP_CONTENT_WARNING,
    inputSchema: z.object({}).strict(),
    scopeChallenge: ({ authInfo }) => {
      if (!authInfo || authInfo.scopes.includes("media")) return;
      return { scopes: ["read", "draft", "media"], ...(credential.kind === "token" ? { errorDescription: tokenPermission } : {}) };
    },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async () => {
    if (!principal.scopes.has("media")) return failure(credential.kind === "token" ? tokenPermission : "The upload images permission is required.");
    try {
      const writer = await getWriter(db, userId);
      if (!writer.ok) return failure(`Draft writes unavailable: ${writer.reason}.`);
      if (credential.kind === "token" && (credential.tokenKind !== "draft" || !credential.mediaUpload)) return failure(tokenPermission);
      const rate = await hitRateLimit(db, { key: `media:prepare:${userId}`, limit: MEDIA_LIMITS.apiHourly * 2, windowSeconds: 3600 });
      if (!rate.allowed) return failure("Image upload ticket rate limit reached. Try again after the rate window resets.");
      if (await exhaustedMediaUploadLimit(db, mediaUploadRules(userId))) return failure("Image upload allowance exhausted. Try again after the rate window resets.");
      // Check that storage can take at least one byte. Admission is decided on upload.
      await checkMediaStorage(db, userId, 1);
      const ticket = await issueMediaUploadTicket(db, principal);
      if (!ticket.ok) return failure(ticket.reason === "pending" ? "Too many unused upload tickets. Use one or wait for it to expire." : "The issuing credential expired. Reconnect to request a new ticket.");
      const uploadUrl = siteUrl("/api/media");
      const authorization = `Bearer ${ticket.raw}`;
      return mcpText(JSON.stringify({
        uploadUrl, method: "POST", authorization, expiresAt: ticket.expiresAt.toISOString(), singleUse: true,
        maxBytes: MEDIA_LIMITS.inputBytes,
        acceptedContentTypes: ["application/octet-stream", "image/<subtype>", "multipart/form-data"],
        exampleCurl: `curl -X POST '${uploadUrl}' -H 'Authorization: ${authorization}' -H 'Content-Type: application/octet-stream' --data-binary '@/path/to/image.png'`,
      }), "media_upload_ticket");
    } catch (error) {
      if (error instanceof MediaError && error.status === 409) return failure(`Image storage limit reached (${error.code}).`);
      console.error("[mcp] tomola_media_upload_prepare: unexpected error:", redactCredentialTokens(safeErrorText(error)));
      return failure("Image upload ticket issuance is temporarily unavailable. Try again later.");
    }
  });
}
