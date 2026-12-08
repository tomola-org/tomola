import { MEDIA_LIMITS } from "~/lib/media";

export function mediaUploadGuide(origin: string): string {
  return `### Upload images before writing a draft

If you can read the image bytes and send an HTTP POST yourself, call tomola_media_upload_prepare with no arguments once the image is ready to send. Then send one image to POST ${origin}/api/media. Use the returned authorization value only in the Authorization header to uploadUrl. Keep it out of URLs, drafts and posts. The ticket works once and expires at expiresAt, which can be less than five minutes away. It does not reserve space or upload allowance, so the upload can still fail. Use the returned image URL in tomola_draft_create.

If the upload times out or disconnects, the image may already be saved and the ticket used. Ask the member to check ${origin}/settings/media before attempting another upload. Do not retry automatically.

Direct REST uploads accept a draft token created at ${origin}/settings/tokens with “Upload images” explicitly selected. The endpoint also accepts OAuth credentials from REST integrations that already hold the separately granted media scope (resource ${origin}/mcp). For OAuth, request media in addition to read and draft when image uploads are needed. When requested, “Upload images” is a separate, preselected option on the consent screen that the member can uncheck. Existing read/draft credentials do not gain this permission. A client registered without media will receive invalid_scope if it requests media; reconnect and register the client again with media included. Cookies and URL tokens are ignored. Uploads use account storage and upload allowances and do not publish anything.

Send the image bytes with Content-Type: application/octet-stream (or an image media type such as image/png), or multipart/form-data with exactly one file part (for example, image). The decoder determines whether the format is supported from the image contents. Maximum image size: ${MEDIA_LIMITS.inputBytes} bytes. Multipart headers are limited to 8192 bytes and 16 lines. The image is rewritten and its original filename is not stored.

Example: curl -X POST '${origin}/api/media' -H 'Authorization: Bearer <token>' -H 'Content-Type: application/octet-stream' --data-binary @diagram.png

201 returns JSON: { mediaId, url, width, height, posterUrl?, posterWidth?, posterHeight?, markdown }. URLs are site-relative. A motion image returns both the animated URL and its still poster URL. The markdown field is a starting example: replace “Describe the image” with a useful description. Still: ![description](url). Motion: [![description](posterUrl)](url).

Use those URLs in the body of a draft, created through POST /api/drafts (a draft PAT) or tomola_draft_create (OAuth draft scope). Give your user the returned approvalUrl (REST also calls it approve_url) to review and publish in the browser. A draft-only image remains readable only by its owner. MCP does not import image URLs; this endpoint receives files only.

The shared member allowance is ${MEDIA_LIMITS.hourly} images/hour across browser and API; API uploads additionally have ${MEDIA_LIMITS.apiHourly}/hour per member across all credentials. A motion/still pair costs two. Image processing failures count; receive/decoder admission refusals do not. A request with a known empty body returns 400 before consuming a ticket or charging upload allowance. A ticket is consumed just before reading the body and stays used if processing or storage fails. Storage limits: ${MEDIA_LIMITS.storedCount} images/member, ${MEDIA_LIMITS.memberStoredBytes} bytes/member and ${MEDIA_LIMITS.siteStoredBytes} bytes/site.

Errors use { error, message }: unauthorized or invalid_upload_ticket (401), forbidden (403, missing permission or unavailable writing), too_large (413), type or generic (400), rate (429, Retry-After and X-RateLimit-*), quota/member_bytes/site_bytes (409), busy (503, Retry-After). For invalid_upload_ticket, request a new ticket with tomola_media_upload_prepare, and reconnect if that fails. Other processing failures may return generic with 408 or 500. Re-uploading the same image returns the same result while that stored image remains active.

### When your AI cannot upload images

If you cannot send image files, for example from a chat-only AI, skip ticket issuance. With draft permission, save the topic draft without images and give the member its approvalUrl. In your reply, provide the image files and their alt text and say where each image belongs. Ask the member to open the draft in the browser and upload the files there. Do not invent an upload endpoint or substitute external image URLs.

If you continue editing after the member adds images, first use tomola_draft_get to read the current draft. MCP can read drafts created by the member's AI connections. Send the version you read as expectedVersion to protect the member's edits.
`;
}
