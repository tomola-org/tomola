import { createHash } from "node:crypto";
import type { APIRequestContext, Page } from "@playwright/test";
import sharp from "sharp";
import { enMessages as en } from "../e2e/helpers";
import { oauthLoopback } from "../e2e/support/oauth-loopback";
import { test, expect, useMember, watchCsp, waitForClientRoute } from "./helpers";

async function authorizeImageClient(page: Page, request: APIRequestContext, redirectUri: string, scope: string, allowed: boolean) {
  const registration = await request.post("/api/auth/oauth2/register", { data: { client_name: allowed ? "Image client enabled" : "Image client unselected", application_type: "native", redirect_uris: [redirectUri], grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none", scope } });
  expect(registration.status()).toBe(201);
  const clientId = (await registration.json()).client_id;
  const verifier = "v".repeat(64);
  const params = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: "code", scope, resource: new URL("/mcp", page.url()).href, code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url") });
  await page.goto(`/api/auth/oauth2/authorize?${params}`);
  await waitForClientRoute(page);
  const permission = page.getByRole("checkbox", { name: en.media_upload_permission, exact: true });
  await expect(permission).toBeChecked();
  await expect(page.getByText(en.media_upload_help, { exact: true })).toBeVisible();
  if (!allowed) await permission.uncheck();
  const origin = new URL(page.url()).origin;
  await page.getByRole("button", { name: en.mcp_allow, exact: true }).click();
  await expect(page).toHaveURL(url => url.href.startsWith(redirectUri) && url.searchParams.has("code"));
  const code = new URL(page.url()).searchParams.get("code")!;
  const exchanged = await request.post("/api/auth/oauth2/token", { form: { grant_type: "authorization_code", client_id: clientId, redirect_uri: redirectUri, code, code_verifier: verifier, resource: `${origin}/mcp` } });
  expect(exchanged.status()).toBe(200);
  const token = await exchanged.json();
  expect(token.scope.split(" ").includes("media")).toBe(allowed);
  return { clientId, token, origin };
}

test("image uploads follow personal token and OAuth permissions under production CSP", async ({ page, request }) => {
  const watch = await watchCsp(page);
  await useMember(page, "upload_client_prod@example.com");
  await page.goto("/settings/tokens");
  await waitForClientRoute(page);
  const bytes = await sharp({ create: { width: 16, height: 8, channels: 3, background: "green" } }).png().toBuffer();
  const send = (token?: string) => page.request.post("/api/media", { headers: { "content-type": "image/png", ...(token ? { authorization: `Bearer ${token}` } : {}) }, data: bytes });
  expect((await send()).status()).toBe(401);
  for (const allowed of [false, true]) {
    await page.getByRole("radio", { name: en.tokens_kind_draft, exact: true }).check();
    const permission = page.getByRole("checkbox", { name: en.media_upload_permission, exact: true });
    await expect(permission).not.toBeChecked();
    await expect(page.getByText(en.media_upload_help, { exact: true })).toBeVisible();
    await page.getByLabel(en.tokens_name, { exact: true }).fill(allowed ? "Image fixture enabled" : "Draft fixture only");
    if (allowed) await permission.check();
    await page.getByRole("button", { name: en.tokens_create, exact: true }).click();
    await expect(page.getByRole("row").filter({ hasText: allowed ? "Image fixture enabled" : "Draft fixture only" })).toBeVisible();
    const shown = page.getByRole("status").locator("code");
    await expect(shown).toHaveText(/^tml_draft_/);
    const token = (await shown.textContent())!;
    const response = await send(token);
    expect(response.status(), await response.text()).toBe(allowed ? 201 : 403);
    if (allowed) {
      const external = await request.post("/api/media", { headers: { authorization: `Bearer ${token}`, origin: "https://client.example", "content-type": "image/png" }, data: bytes });
      expect(external.status(), await external.text()).toBe(201);
    }
    await expect(page.getByRole("row").filter({ hasText: allowed ? "Image fixture enabled" : "Draft fixture only" })).toContainText(allowed ? en.media_upload_permission : en.tokens_kind_draft_short);
    if (!allowed) await expect(page.getByRole("row").filter({ hasText: "Draft fixture only" })).not.toContainText(en.media_upload_permission);
  }
  const loopback = await oauthLoopback();
  try {
    for (const allowed of [false, true]) {
      const { clientId, token } = await authorizeImageClient(page, request, loopback.redirectURI, "draft media", allowed);
      const response = await request.post("/api/media", { headers: { authorization: `Bearer ${token.access_token}`, "content-type": "image/png" }, data: bytes });
      expect(response.status()).toBe(allowed ? 201 : 403);
      await page.goto("/settings/connections");
      const connection = page.getByRole("main").locator("section").filter({ hasText: clientId });
      if (allowed) await expect(connection).toContainText(en.media_upload_permission);
      else await expect(connection).not.toContainText(en.media_upload_permission);
    }
  } finally { await loopback.close(); }
  expect(watch.violations).toEqual([]); expect(watch.pageErrors).toEqual([]); expect(watch.hydrationWarnings).toEqual([]);
});

test("OAuth consent allows a shell client to upload with a ticket and open the resulting private draft", async ({ page, request }) => {
  await useMember(page, "upload_ticket_prod@example.com");
  await page.goto("/settings/tokens");
  const loopback = await oauthLoopback();
  const call = (token: string, name: string, args: object = {}) => request.post("/mcp", {
    headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": name },
    data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "Image ticket fixture", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {},
    } } },
  });
  const result = async (response: Awaited<ReturnType<typeof call>>) => {
    expect(response.status()).toBe(200);
    const { result } = await response.json();
    expect(result.isError).not.toBe(true);
    return JSON.parse(result.content[0].text.split("\n---\n").at(-1));
  };
  try {
    const scope = "read draft media";
    const denied = await authorizeImageClient(page, request, loopback.redirectURI, scope, false);
    expect(denied.token.scope.split(" ").sort()).toEqual(["draft", "read"]);
    const noPermission = await call(denied.token.access_token, "tomola_media_upload_prepare");
    expect(noPermission.status()).toBe(403);
    expect(noPermission.headers()["www-authenticate"]).toContain('scope="read draft media"');
    expect((await result(await call(denied.token.access_token, "tomola_capabilities"))).actions.saveDrafts.status).toBe("available");

    await page.goto("/settings/tokens");
    const { token, origin } = await authorizeImageClient(page, request, loopback.redirectURI, scope, true);
    const ticket = await result(await call(token.access_token, "tomola_media_upload_prepare"));
    expect(ticket).toMatchObject({ uploadUrl: `${origin}/api/media`, method: "POST", authorization: expect.stringMatching(/^Bearer tmu_/), singleUse: true });
    const bytes = await sharp({ create: { width: 16, height: 8, channels: 3, background: "purple" } }).png().toBuffer();
    const upload = () => request.post(ticket.uploadUrl, { headers: { authorization: ticket.authorization, "content-type": "application/octet-stream" }, data: bytes });
    const response = await upload();
    expect(response.status()).toBe(201);
    const { url, markdown } = await response.json();
    expect((await upload()).status()).toBe(401);
    const draft = await result(await call(token.access_token, "tomola_draft_create", { kind: "topic", lang: "en", title: "Local image draft", body: `Prepared image\n\n${markdown}` }));
    expect(draft).toMatchObject({ status: "pending", body: expect.stringContaining(url) });
    await page.goto(draft.approvalUrl);
    await expect(page.getByRole("textbox", { name: en.field_body, exact: true })).toHaveValue(draft.body);
    expect((await page.request.get(url)).status()).toBe(200);
    expect((await request.get(url)).status()).toBe(404);
  } finally { await loopback.close(); }
});
