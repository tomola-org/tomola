import { and, eq, sql } from "drizzle-orm";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { handleDraftCreate } from "~/lib/api/drafts-api.server";
import { handleMediaUpload } from "~/lib/api/media-api.server";
import * as mediaTickets from "~/lib/api/media-tickets.server";
import { getAuth } from "~/lib/auth/auth.server";
import { apiTokens, media, mediaUploadTickets, mcpRevokedToken, oauthClient, oauthConsent, profiles, rateLimits } from "~/lib/db/schema";
import { createTopic } from "~/lib/entries.server";
import { tokenDigest } from "~/lib/mcp/auth.server";
import { revokedLineId } from "~/lib/mcp/line.server";
import { handleMcpRequest, handlePublicMcpRequest } from "~/lib/mcp/server.server";
import { MEDIA_LIMITS, MediaError } from "~/lib/media";
import * as processing from "~/lib/media-processing.server";
import { ANON_IP_LIMIT, hitRateLimit } from "~/lib/rate-limit.server";
import { createApiToken, revokeApiToken } from "~/lib/tokens.server";
import { loader as mediaFile } from "~/routes/media-file";
import { deferred } from "./helpers/deferred";
import { parseBlocks } from "./helpers/md";
import { PG_MODE } from "./helpers/pg-test";
import { BASE, setupRouteHarness, type RouteHarness } from "./helpers/route-harness";

const owner = "upload_ticket_owner", viewer = "upload_ticket_viewer";
const toolName = "tomola_media_upload_prepare";
const invalidTicket = {
  error: "invalid_upload_ticket",
  message: "Get a new ticket with tomola_media_upload_prepare. If requesting a new ticket fails, reconnect.",
};
let h: RouteHarness, source: Uint8Array<ArrayBuffer>, pat: string, patId: number;
const userId = () => h.ids[owner];
const counter = async (name: string) => {
  const [row] = await h.db.select().from(rateLimits).where(and(eq(rateLimits.key, name), sql`${rateLimits.expiresAt} > now()`));
  return row?.count ?? 0;
};
const charge = (name: string, cost: number, limit: number) => hitRateLimit(h.db, { key: name, cost, limit, windowSeconds: 3600 });
const imageCounters = () => Promise.all([counter(`media:member:${userId()}`), counter(`media:api:${userId()}`)]);
const prepares = () => counter(`media:prepare:${userId()}`);

beforeAll(async () => {
  h = await setupRouteHarness();
  await h.signIn(owner);
  await h.signIn(viewer);
  source = new Uint8Array(await sharp({ create: { width: 16, height: 8, channels: 3, background: "blue" } }).png().toBuffer());
}, 120_000);
afterAll(() => h?.restore());
beforeEach(async () => {
  await h.db.delete(mediaUploadTickets);
  await h.db.delete(apiTokens);
  await h.db.delete(media);
  await h.db.delete(rateLimits);
  await h.db.update(profiles).set({ suspendedUntil: null }).where(eq(profiles.userId, userId()));
  const result = await createApiToken(h.db, userId(), { name: "Ticket fixture", kind: "draft", mediaUpload: true, expiresInDays: null });
  if (!result.ok) throw new Error(result.error);
  pat = result.token;
  patId = result.summary.id;
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

let sequence = 0;
async function oauth({ scope = "read draft media", line = true, seconds = 900 } = {}) {
  const clientId = `upload-ticket-fixture-${++sequence}`, consentId = `consent-${clientId}`, lineId = line ? `line-${clientId}` : null;
  const scopes = scope.split(" "), exp = Math.floor(Date.now() / 1000) + seconds;
  await h.db.insert(oauthClient).values({ id: clientId, clientId, scopes, redirectUris: [`${BASE}/callback`] });
  await h.db.insert(oauthConsent).values({ id: consentId, userId: userId(), clientId, scopes, createdAt: new Date(), updatedAt: new Date() });
  const auth = await getAuth();
  const { token } = await auth.api.signJWT({ body: { payload: {
    sub: userId(), iss: `${BASE}/api/auth`, aud: `${BASE}/mcp`, client_id: clientId,
    tomola_consent: consentId, ...(lineId === null ? {} : { tomola_line: lineId }), scope, exp,
  } } });
  return { token, clientId, consentId, lineId, expiry: new Date(exp * 1000) };
}

function mcpRequest(token: string, method: string, params: object = {}, path = "/mcp") {
  return new Request(`${BASE}${path}`, { method: "POST", headers: {
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    "content-type": "application/json", accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": method,
    ...(method === "tools/call" ? { "Mcp-Name": (params as { name: string }).name } : {}),
  }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "Upload ticket fixture", version: "1" },
    "io.modelcontextprotocol/clientCapabilities": {},
  } } }) });
}
async function mcp(token: string, name: string, args: object = {}) {
  return handleMcpRequest(mcpRequest(token, "tools/call", { name, arguments: args }), { db: h.db, auth: await getAuth(), baseURL: BASE });
}
const prepare = (token = pat, args: object = {}) => mcp(token, toolName, args);
async function toolResult(response: Response) {
  expect(response.status).toBe(200);
  return (await response.json()).result;
}
async function prepareError(response: Response, message: RegExp) {
  const result = await toolResult(response);
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toMatch(message);
}
async function toolJson(response: Response) {
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  const result = await toolResult(response);
  expect(result.isError).not.toBe(true);
  return JSON.parse(parseBlocks(result.content[0].text)[0].body);
}
async function ticket(token = pat) {
  return (await toolJson(await prepare(token))).authorization as string;
}
const digestOf = (authorization: string) => tokenDigest(authorization.slice("Bearer ".length));
async function rowOf(authorization: string) {
  return (await h.db.select().from(mediaUploadTickets).where(eq(mediaUploadTickets.tokenHash, digestOf(authorization))))[0];
}
function uploadRequest(authorization: string, body: BodyInit | null = source, headers: Record<string, string> = {}) {
  return new Request(`${BASE}/api/media`, { method: "POST", headers: {
    authorization, ...(body instanceof FormData ? {} : { "content-type": "application/octet-stream" }), ...headers,
  }, body });
}
const send = (authorization: string, body?: BodyInit) => handleMediaUpload(uploadRequest(authorization, body), { db: h.db });

async function refusedUpload(authorization: string, status: number, headers: Record<string, string> = {}) {
  const request = uploadRequest(authorization, source, headers);
  const response = await handleMediaUpload(request, { db: h.db });
  expect(response.status).toBe(status);
  expect(request.bodyUsed).toBe(false);
  return response;
}

it.each(["oauth", "token"] as const)("uploads raw and multipart images with a %s ticket, then creates a private draft", async authKind => {
  vi.stubEnv("VILLAGES", "");
  const credential = authKind === "oauth" ? await oauth() : null;
  const token = credential?.token ?? pat;
  const logs = ["log", "warn", "info", "error"].map(level => vi.spyOn(console, level as "log").mockImplementation(() => {}));
  for (const multipart of [false, true]) {
    const reply = await toolJson(await prepare(token));
    const { authorization } = reply;
    expect(reply).toMatchObject({
      authorization: expect.stringMatching(/^Bearer tmu_[A-Za-z0-9_-]{43}$/),
      uploadUrl: `${BASE}/api/media`, method: "POST", singleUse: true, maxBytes: MEDIA_LIMITS.inputBytes,
      acceptedContentTypes: ["application/octet-stream", "image/<subtype>", "multipart/form-data"],
      exampleCurl: `curl -X POST '${BASE}/api/media' -H 'Authorization: ${authorization}' -H 'Content-Type: application/octet-stream' --data-binary '@/path/to/image.png'`,
    });
    const row = await rowOf(authorization);
    expect(row).toMatchObject({
      userId: userId(), authKind, consentId: credential?.consentId ?? null, clientId: credential?.clientId ?? null,
      accessTokenDigest: credential ? tokenDigest(credential.token) : null, lineId: credential?.lineId ?? null, tokenId: credential ? null : patId, consumedAt: null,
    });
    expect(JSON.stringify(row)).not.toContain(authorization.slice(7));
    expect(row.expiresAt.toISOString()).toBe(reply.expiresAt);
    expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBe(5 * 60_000);
    const form = new FormData();
    form.append("image", new File([source], "diagram.png", { type: "image/png" }));
    const response = await send(authorization, multipart ? form : source);
    expect(response.status).toBe(201);
    const { mediaId, url, markdown } = await response.json();
    expect(mediaId).toMatch(/^[a-f0-9]{64}$/);
    expect(markdown).toBe(`![Describe the image](${url})`);
    expect((await rowOf(authorization)).consumedAt).toBeInstanceOf(Date);
    const draft = await toolJson(await mcp(token, "tomola_draft_create", { kind: "topic", title: "Image ticket fixture", lang: "en", body: `Local figure\n\n${markdown}` }));
    expect(draft).toMatchObject({ status: "pending", body: expect.stringContaining(url), approvalUrl: `${BASE}/drafts/${draft.id}` });
    for (const [handle, status] of [[owner, 200], [viewer, 404]] as const) {
      const result = await mediaFile({ request: h.request(url, { as: handle }) });
      expect(result.status).toBe(status);
    }
    await refusedUpload(authorization, 401);
    expect(JSON.stringify(logs.flatMap(log => log.mock.calls))).not.toContain(authorization.slice(7));
  }
  expect(await imageCounters()).toEqual([2, 2]);
});

it("keeps the shorter credential expiry for OAuth and PAT tickets", async () => {
  const oauthCredential = await oauth({ seconds: 100 });
  const patExpiry = new Date(Date.now() + 90_000);
  await h.db.update(apiTokens).set({ expiresAt: patExpiry }).where(eq(apiTokens.id, patId));
  for (const [token, expiry] of [[oauthCredential.token, oauthCredential.expiry], [pat, patExpiry]] as const) {
    const reply = await toolJson(await prepare(token));
    expect(reply.expiresAt).toBe(expiry.toISOString());
    expect((await rowOf(reply.authorization)).expiresAt).toEqual(expiry);
  }
});

it("shares the anonymous IP limit for unknown, expired and already used tickets", async () => {
  vi.stubEnv("TRUSTED_PROXY_HOPS", "1");
  const used = await ticket(), expired = await ticket();
  expect((await send(used)).status).toBe(201);
  const time = new Date(Date.now() - 1_000);
  await h.db.update(mediaUploadTickets).set({ createdAt: new Date(time.getTime() - 2_000), expiresAt: time })
    .where(eq(mediaUploadTickets.tokenHash, digestOf(expired)));
  const ip = "192.0.2.36", key = `ip:anon:${ip}`;
  await charge(key, ANON_IP_LIMIT.limit - 3, ANON_IP_LIMIT.limit);
  for (const [authorization, status] of [[used, 401], [expired, 401], ["Bearer tmu_unknown", 401], [used, 429]] as const) {
    const response = await refusedUpload(authorization, status, { "x-forwarded-for": ip });
    expect(await response.json()).toMatchObject(status === 401 ? invalidTicket : { error: "rate" });
    if (status === 401) expect(response.headers.get("www-authenticate")).toBe("Bearer");
  }
  expect(await counter(key)).toBe(ANON_IP_LIMIT.limit + 1);
  expect(await imageCounters()).toEqual([1, 1]);
});

it("keeps unauthorized responses for direct credentials and anonymous uploads", async () => {
  const { token, expiry } = await oauth();
  await revokeApiToken(h.db, userId(), patId);
  await h.db.insert(mcpRevokedToken).values({ id: tokenDigest(token), expiresAt: expiry });
  for (const authorization of ["", `Bearer ${pat}`, `Bearer ${token}`]) {
    const response = await refusedUpload(authorization, 401);
    expect(await response.json()).toEqual({
      error: "unauthorized",
      message: "Send a valid Bearer token. Cookies and URL tokens are not accepted.",
    });
    expect(response.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`);
  }
});

it("accepts upload tickets only on POST /api/media", async () => {
  const authorization = await ticket();
  expect((await prepare(authorization.slice(7))).status).toBe(401);
  const draft = await handleDraftCreate(new Request(`${BASE}/api/drafts`, { method: "POST", headers: {
    authorization, "content-type": "application/json",
  }, body: JSON.stringify({ kind: "topic", body: "Ticket boundary", lang: "en" }) }));
  expect(draft.status).toBe(401);
  const reply = await handleMediaUpload(new Request(`${BASE}/api/media`, { headers: { authorization } }));
  expect(reply.status).toBe(405);
  expect((await rowOf(authorization)).consumedAt).toBeNull();
});

it("preserves existing read and draft support and challenges for the whole scope set only when needed", async () => {
  const { token } = await oauth({ scope: "read draft" });
  const post = await createTopic(h.db, userId(), { body: "Existing read scope fixture", lang: "en" });
  if (!post.ok) throw new Error(post.error);
  const thread = await toolResult(await mcp(token, "tomola_thread", { id: post.id }));
  expect(thread.content.map((item: { text: string }) => item.text).join()).toContain("Existing read scope fixture");
  const draft = await toolJson(await mcp(token, "tomola_draft_create", { kind: "topic", body: "Existing draft scope fixture", lang: "en" }));
  expect(draft.status).toBe("pending");
  expect(await toolJson(await mcp(token, "tomola_draft_get", { id: draft.id }))).toMatchObject({ id: draft.id });
  const response = await prepare(token);
  expect(response.status).toBe(403);
  expect(response.headers.get("www-authenticate")).toContain('scope="read draft media"');
  expect(await response.json()).toMatchObject({ error: "insufficient_scope" });
  for (const kind of ["draft", "read"] as const) {
    const plain = await createApiToken(h.db, userId(), { name: "No image permission", kind });
    if (!plain.ok) throw new Error(plain.error);
    const rejected = await prepare(plain.token);
    expect(rejected.status).toBe(403);
    expect(JSON.stringify(await rejected.json())).toContain("Create a new draft token with Upload images enabled.");
  }
  expect(await prepares()).toBe(0);
});

it("keeps the tool on the member endpoint and rejects every input field", async () => {
  vi.stubEnv("PUBLIC_READING", "1");
  vi.stubEnv("VILLAGES", "");
  const anonymous = await handlePublicMcpRequest(mcpRequest("", "tools/list", {}, "/mcp/public"), { db: h.db, baseURL: BASE });
  expect((await anonymous.json()).result.tools.map((tool: { name: string }) => tool.name)).not.toContain(toolName);
  const authenticated = await handleMcpRequest(mcpRequest(pat, "tools/list"), { db: h.db, auth: await getAuth(), baseURL: BASE });
  expect((await authenticated.json()).result.tools).toContainEqual(expect.objectContaining({
    name: toolName, inputSchema: expect.objectContaining({ additionalProperties: false }),
  }));
  const invalid = await prepare(pat, { fileName: "image.png" });
  const payload = await invalid.json();
  expect(payload.error ?? payload.result?.isError).toBeTruthy();
  expect(await h.db.select().from(mediaUploadTickets)).toEqual([]);
  expect(await prepares()).toBe(0);
});

it("advertises available upload methods for OAuth and draft tokens", async () => {
  const { token } = await oauth();
  const draftReview = `${BASE}/drafts`, mediaUrl = `${BASE}/api/media`;
  const methods = [
    { type: "ticket", tool: toolName, requires: ["read_image_bytes", "send_http_post"] },
    { type: "browser", url: draftReview, draftCreationScope: "draft" },
  ];
  const capabilities = (credential: string) => mcp(credential, "tomola_capabilities").then(toolJson);
  for (const [credential, expected] of [[token, methods], [pat, [...methods, { type: "rest", url: mediaUrl, authorization: "current_draft_token" }]]] as const) {
    const result = await capabilities(credential);
    expect(result.links).toMatchObject({ draftReview, uploadMedia: mediaUrl });
    expect(result.actions.uploadMedia).toEqual({ status: "available", methods: expected });
  }
  const limited = await oauth({ scope: "read draft" });
  expect((await capabilities(limited.token)).actions.uploadMedia).toEqual({ status: "missing_scope", missingScopes: ["media"] });
  await h.db.update(profiles).set({ suspendedUntil: new Date(Date.now() + 60_000) }).where(eq(profiles.userId, userId()));
  expect((await capabilities(token)).actions.uploadMedia).toEqual({ status: "writing_unavailable" });
});

it("keeps a ticket unused when headers, upload allowance or receive admission reject it", async () => {
  const authorization = await ticket();
  await refusedUpload(authorization, 413, { "content-length": String(MEDIA_LIMITS.inputBytes + 1) });
  await refusedUpload(authorization, 400, { "content-type": "text/plain" });
  await refusedUpload(authorization, 400, { "content-type": "multipart/form-data" });
  const entered = Array.from({ length: MEDIA_LIMITS.receivingPerMember }, () => deferred());
  const release = deferred();
  const occupied = entered.map(slot => processing.withReceiveSlot(userId(), () => { slot.resolve(); return release.promise; }));
  try {
    await Promise.all(entered.map(slot => slot.promise));
    const busy = await refusedUpload(authorization, 503);
    expect(await busy.json()).toMatchObject({ error: "busy" });
  } finally {
    release.resolve();
    await Promise.all(occupied);
  }
  expect(await imageCounters()).toEqual([0, 0]);
  expect((await rowOf(authorization)).consumedAt).toBeNull();
  await charge(`media:api:${userId()}`, MEDIA_LIMITS.apiHourly, MEDIA_LIMITS.apiHourly);
  const limited = await refusedUpload(authorization, 429);
  expect(limited.headers.get("retry-after")).toMatch(/^\d+$/);
  expect((await rowOf(authorization)).consumedAt).toBeNull();
  expect(await imageCounters()).toEqual([0, MEDIA_LIMITS.apiHourly]);
});

it("charges a damaged image once and keeps its ticket used", async () => {
  const authorization = await ticket();
  expect((await send(authorization, "damaged image")).status).toBe(400);
  expect((await rowOf(authorization)).consumedAt).toBeInstanceOf(Date);
  await refusedUpload(authorization, 401);
  expect(await imageCounters()).toEqual([1, 1]);
  expect(await h.db.select().from(media)).toEqual([]);
});

it("rejects known empty bodies before consuming the ticket or charging the allowance", async () => {
  const authorization = await ticket();
  const requests = [uploadRequest(authorization, null), uploadRequest(authorization, source, { "content-length": "0" })];
  for (const request of requests) {
    const response = await handleMediaUpload(request, { db: h.db });
    expect(response.status).toBe(400);
    expect(request.bodyUsed).toBe(false);
    expect((await rowOf(authorization)).consumedAt).toBeNull();
    expect(await imageCounters()).toEqual([0, 0]);
  }
  expect((await send(authorization)).status).toBe(201);
  expect((await rowOf(authorization)).consumedAt).toBeInstanceOf(Date);
  expect(await imageCounters()).toEqual([1, 1]);
});

it("consumes the ticket before reading an empty stream of unknown length", async () => {
  const authorization = await ticket();
  let consumedAtRead: Date | null = null;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      consumedAtRead = (await rowOf(authorization)).consumedAt;
      controller.close();
    },
  }, { highWaterMark: 0 });
  const request = new Request(`${BASE}/api/media`, {
    method: "POST", headers: { authorization, "content-type": "application/octet-stream" }, body, duplex: "half",
  } as RequestInit);
  expect(request.headers.has("content-length")).toBe(false);
  expect((await handleMediaUpload(request, { db: h.db })).status).toBe(400);
  expect(consumedAtRead).toBeInstanceOf(Date);
  expect(await imageCounters()).toEqual([1, 1]);
});

it("keeps a ticket used after a decoding admission refusal without charging image rates", async () => {
  const authorization = await ticket();
  vi.spyOn(processing, "processUploadedMedia").mockRejectedValueOnce(new MediaError("generic", 503));
  expect((await send(authorization)).status).toBe(503);
  expect((await rowOf(authorization)).consumedAt).toBeInstanceOf(Date);
  expect(await imageCounters()).toEqual([0, 0]);
});

it("redacts the ticket from upload logs and error responses", async () => {
  const authorization = await ticket();
  const raw = authorization.slice(7);
  vi.spyOn(processing, "processUploadedMedia").mockRejectedValueOnce(new Error(`Unexpected Authorization: ${authorization} (ticket ${raw})`));
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const response = await send(authorization);
  expect(response.status).toBe(500);
  expect(await response.text()).not.toContain("tmu_");
  expect(log).toHaveBeenCalledOnce();
  expect(JSON.stringify(log.mock.calls)).toContain("[credential removed]");
  expect(JSON.stringify(log.mock.calls)).not.toContain("tmu_");
});

it("logs a safe summary of unexpected ticket issuance failures", async () => {
  const authorization = await ticket();
  const { token } = await oauth();
  vi.spyOn(mediaTickets, "issueMediaUploadTicket").mockRejectedValueOnce(new Error(`Fixture insert failed: ${authorization} ${pat} ${token}`));
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const result = await toolResult(await prepare(token));
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain("temporarily unavailable");
  expect(log).toHaveBeenCalledOnce();
  const details = JSON.stringify(log.mock.calls);
  expect(details).toContain("Fixture insert failed");
  for (const credential of [authorization.slice(7), pat, token]) {
    expect(details).not.toContain(credential);
    expect(JSON.stringify(result)).not.toContain(credential);
  }
});

it("limits unused tickets separately from issuance attempts, including failed calls", async () => {
  const active = [];
  for (let i = 0; i < 5; i++) active.push(await ticket());
  await prepareError(await prepare(), /Too many unused upload tickets/);
  expect(await prepares()).toBe(6);
  expect(await imageCounters()).toEqual([0, 0]);
  expect((await send(active[0])).status).toBe(201);
  await ticket();
  expect((await h.db.select().from(mediaUploadTickets)).filter(row => !row.consumedAt)).toHaveLength(5);
  const hourly = MEDIA_LIMITS.apiHourly * 2;
  await charge(`media:prepare:${userId()}`, hourly - 7, hourly);
  await prepareError(await prepare(), /ticket rate limit reached/);
  expect(await prepares()).toBe(hourly + 1);
  expect(await h.db.select().from(mediaUploadTickets)).toHaveLength(6);
  expect(await imageCounters()).toEqual([1, 1]);
});

it.each([["member", MEDIA_LIMITS.hourly], ["api", MEDIA_LIMITS.apiHourly]] as const)("refuses issuance when the %s image allowance is exhausted without charging it", async (name, limit) => {
  const key = `media:${name}:${userId()}`;
  await charge(key, limit, limit);
  await prepareError(await prepare(), /allowance exhausted/);
  expect(await prepares()).toBe(1);
  expect(await counter(key)).toBe(limit);
  expect(await h.db.select().from(mediaUploadTickets)).toEqual([]);
});

it.each(["quota", "member_bytes", "site_bytes"] as const)("refuses issuance when storage reaches %s without charging image rates", async code => {
  const uploadedBy = code === "site_bytes" ? h.ids[viewer] : userId();
  const total = code === "quota" ? MEDIA_LIMITS.storedCount : 1;
  await h.db.insert(media).values(Array.from({ length: total }, (_, i) => ({
    id: tokenDigest(`storage-fixture-${i}`), uploadedBy, bytes: Buffer.from([0]), mime: "image/webp", width: 1, height: 1, byteSize: 1,
  })));
  const key = code === "site_bytes" ? "siteStoredBytes" : "memberStoredBytes";
  const original = MEDIA_LIMITS[key];
  if (code !== "quota") Object.defineProperty(MEDIA_LIMITS, key, { value: 1 });
  try { await prepareError(await prepare(), new RegExp(code)); }
  finally { Object.defineProperty(MEDIA_LIMITS, key, { value: original }); }
  expect(await prepares()).toBe(1);
  expect(await imageCounters()).toEqual([0, 0]);
  expect(await h.db.select().from(mediaUploadTickets)).toEqual([]);
});

it.each(["consent", "scope", "client", "line", "access", "access without line"] as const)("refuses an OAuth ticket after %s revocation", async revocation => {
  const { token, clientId, consentId, lineId, expiry } = await oauth({ line: revocation !== "access without line" });
  const authorization = await ticket(token);
  if (revocation === "consent") await h.db.delete(oauthConsent).where(eq(oauthConsent.id, consentId));
  else if (revocation === "scope") await h.db.update(oauthConsent).set({ scopes: ["read", "draft"] }).where(eq(oauthConsent.id, consentId));
  else if (revocation === "client") await h.db.update(oauthClient).set({ disabled: true }).where(eq(oauthClient.clientId, clientId));
  else await h.db.insert(mcpRevokedToken).values({ id: revocation === "line" ? revokedLineId(lineId!) : tokenDigest(token), expiresAt: expiry });
  await refusedUpload(authorization, 401);
  expect((await rowOf(authorization)).consumedAt).toBeNull();
  expect(await imageCounters()).toEqual([0, 0]);
});

it.each(["revoke", "delete", "expire", "remove permission"] as const)("refuses a PAT ticket after issuer change: %s", async change => {
  const authorization = await ticket();
  if (change === "revoke") await revokeApiToken(h.db, userId(), patId);
  if (change === "delete") await h.db.delete(apiTokens).where(eq(apiTokens.id, patId));
  if (change === "expire") await h.db.update(apiTokens).set({ expiresAt: new Date(Date.now() - 1_000) }).where(eq(apiTokens.id, patId));
  if (change === "remove permission") await h.db.update(apiTokens).set({ mediaUpload: false }).where(eq(apiTokens.id, patId));
  await refusedUpload(authorization, 401);
  expect((await rowOf(authorization))?.consumedAt).toBe(change === "delete" ? undefined : null);
  expect(await imageCounters()).toEqual([0, 0]);
});

it("checks member suspension and rechecks issuer revocation inside the receive slot", async () => {
  const authorization = await ticket();
  await h.db.update(profiles).set({ suspendedUntil: new Date(Date.now() + 5 * 60_000) }).where(eq(profiles.userId, userId()));
  const response = await refusedUpload(authorization, 403);
  expect(await response.json()).toMatchObject({ error: "forbidden" });
  await prepareError(await prepare(), /Draft writes unavailable: suspended/);
  expect(await prepares()).toBe(1);
  await h.db.update(profiles).set({ suspendedUntil: null }).where(eq(profiles.userId, userId()));
  const receive = processing.withReceiveSlot;
  vi.spyOn(processing, "withReceiveSlot").mockImplementationOnce((member, work) => receive(member, async () => {
    await revokeApiToken(h.db, member, patId);
    return work();
  }));
  await refusedUpload(authorization, 401);
  expect((await rowOf(authorization)).consumedAt).toBeNull();
  expect(await imageCounters()).toEqual([0, 0]);
  expect(await receive(userId(), async () => true)).toBe(true);
});

it.skipIf(!PG_MODE)("uses one SQL update to consume a ticket once across concurrent PostgreSQL requests", { tags: ["postgres"] }, async () => {
  const authorization = await ticket();
  const tokenHash = digestOf(authorization);
  const results = await Promise.all(Array.from({ length: 4 }, () => mediaTickets.consumeMediaUploadTicket(h.db, tokenHash)));
  expect(results.filter(Boolean)).toHaveLength(1);
  expect((await rowOf(authorization)).consumedAt).toBeInstanceOf(Date);
});

it.skipIf(!PG_MODE)("admits both simultaneous receive requests but reads, saves and charges only one", { tags: ["postgres"] }, async () => {
  const authorization = await ticket();
  const receive = processing.withReceiveSlot;
  const bothAdmitted = deferred();
  let entered = 0;
  vi.spyOn(processing, "withReceiveSlot").mockImplementation((member, work) => receive(member, async () => {
    if (++entered === 2) bothAdmitted.resolve();
    await bothAdmitted.promise;
    return work();
  }));
  const requests = [uploadRequest(authorization), uploadRequest(authorization)];
  const responses = await Promise.all(requests.map(request => handleMediaUpload(request, { db: h.db })));
  expect(responses.map(response => response.status).sort()).toEqual([201, 401]);
  expect(await responses.find(response => response.status === 401)?.json()).toEqual(invalidTicket);
  expect(requests.filter(request => request.bodyUsed)).toHaveLength(1);
  expect(await h.db.select().from(media)).toHaveLength(1);
  expect(await imageCounters()).toEqual([1, 1]);
});

it.skipIf(!PG_MODE)("serializes concurrent PostgreSQL issuance across the member's connections", { tags: ["postgres"] }, async () => {
  const { token } = await oauth();
  const responses = await Promise.all(Array.from({ length: 10 }, (_, i) => prepare(i % 2 ? pat : token)));
  const results = await Promise.all(responses.map(toolResult));
  expect(results.filter(result => !result.isError)).toHaveLength(5);
  expect(results.filter(result => result.isError)).toHaveLength(5);
  const rows = await h.db.select().from(mediaUploadTickets);
  expect(rows).toHaveLength(5);
  expect(rows.every(row => row.consumedAt === null)).toBe(true);
  expect(await prepares()).toBe(10);
  expect(await imageCounters()).toEqual([0, 0]);
});
