import { createServer } from "node:http";
import { expect, test, useMember } from "./helpers";
import { uiMessages, waitForHydration } from "../e2e/helpers";
import { EMBED_OWNER, EMBED_READER, EMBED_SLUG, EMBED_TITLE } from "./village-embed-fixtures";

test.describe("public village embeds in the production build", () => {
  test.skip(process.env.E2E_VILLAGES !== "1" || process.env.PUBLIC_READING !== "1", "Requires public reading and villages");

  test("only the embedded list can be framed on another origin and its links open a new tab", async ({ page, context, baseURL }) => {
    const villageURL = `${baseURL}/v/${EMBED_SLUG}`;
    const server = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><iframe name="embed" src="${villageURL}/embed"></iframe><iframe name="village" src="${villageURL}"></iframe>`);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing fixture server address");
      const framed = page.frameLocator('iframe[name="embed"]');
      const blocked = page.waitForEvent("console", { predicate: message =>
        message.type() === "error" && message.text().includes("frame-ancestors 'none'") });
      await page.goto(`http://127.0.0.1:${address.port}`);
      await blocked;
      await expect(framed.getByRole("link", { name: EMBED_TITLE })).toBeVisible();
      await expect(page.frameLocator('iframe[name="village"]').getByRole("heading", { name: "Garden blog" })).toHaveCount(0);
      const opened = context.waitForEvent("page");
      const report = context.waitForEvent("response", response => {
        const request = response.request();
        return request.method() === "POST" && request.url().includes("/translations") && request.postDataJSON()?.intent === "read";
      });
      await framed.getByRole("link", { name: EMBED_TITLE }).click();
      const article = await opened;
      await article.waitForLoadState();
      await expect(article).toHaveURL(/\/t\/\d+\?lang=en$/);
      await expect(article.getByRole("heading", { name: EMBED_TITLE })).toBeVisible();
      const response = await report;
      expect(response.status()).toBe(200);
      expect(response.request().postDataJSON()).toMatchObject({ internal: false, embedded: true, referrerHost: "" });
      await expect(framed.getByRole("link", { name: EMBED_TITLE })).toBeVisible();
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  test("the owner alone can copy the iframe code from village management", async ({ page, browser, baseURL }) => {
    await useMember(page, EMBED_OWNER);
    await page.goto(`/v/${EMBED_SLUG}?manage=1`);
    const messages = await uiMessages(page);
    const field = page.getByRole("textbox", { name: messages.village_embed_heading });
    const code = `<iframe src="${baseURL}/v/${EMBED_SLUG}/embed" title="Garden blog" loading="lazy" style="width:100%;height:480px;border:0"></iframe>`;
    await expect(field).toHaveValue(code);
    await expect(field).not.toBeEditable();
    await waitForHydration(page);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.getByRole("button", { name: messages.village_embed_copy, exact: true }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(code);
    const other = await browser.newContext({ baseURL, ignoreHTTPSErrors: true, locale: "en-US" });
    try {
      const reader = await other.newPage();
      await useMember(reader, EMBED_READER);
      await reader.goto(`${baseURL}/v/${EMBED_SLUG}?manage=1`);
      await expect(reader.getByRole("textbox", { name: messages.village_embed_heading })).toHaveCount(0);
    } finally { await other.close(); }
  });

  test("production responses preserve the framing boundary and anonymous embed headers", async ({ request, baseURL }) => {
    for (const path of ["/", `/v/${EMBED_SLUG}`, "/login"]) {
      const response = await request.get(baseURL + path);
      expect(response.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");
    }
    const first = await request.get(`${baseURL}/v/${EMBED_SLUG}/embed`);
    const cookie = await request.get(`${baseURL}/v/${EMBED_SLUG}/embed`, { headers: { Cookie: "better-auth.session_token=ignored; PARAGLIDE_LOCALE=ja" } });
    expect(first.status()).toBe(200);
    expect(await cookie.text()).toBe(await first.text());
    for (const response of [first, cookie]) {
      expect(response.headers()["content-security-policy"]).toBe("default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors *");
      expect(response.headers()["cache-control"]).toBe("private, no-store");
      expect(response.headers()["vary"].split(",").map(value => value.trim().toLowerCase())).toContain("accept-language");
      expect(response.headers()["x-robots-tag"]).toBe("noindex");
      expect(response.headers()["set-cookie"]).toBeUndefined();
      expect(response.headers()["x-frame-options"]).toBeUndefined();
    }
  });
});
