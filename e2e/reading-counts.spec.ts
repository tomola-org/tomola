import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { state, waitForClientRoute } from "./helpers";

const fixtures = () => JSON.parse(fs.readFileSync(path.join(state().dir, "reading-counts.json"), "utf8")) as number[];

test("anonymous original and translated displays report once, and client navigation is internal", async ({ page }) => {
  const [first, next] = fixtures();
  const reads: Array<{ internal: boolean; referrerHost?: string }> = [];
  const responses: number[] = [];
  page.on("request", request => { if (request.method() === "POST" && request.url().includes("/translations") && request.postDataJSON()?.intent === "read") reads.push(request.postDataJSON()); });
  page.on("response", response => { const request = response.request(); if (request.method() === "POST" && request.url().includes("/translations") && request.postDataJSON()?.intent === "read") responses.push(response.status()); });
  await page.goto(`/t/${first}?lang=ja&sl=ja`);
  await expect.poll(() => responses.length).toBe(1);
  expect(reads).toEqual([{ intent: "read", ids: [], internal: false, shared: true, referrerHost: "", shown: "original", mark: expect.any(String) }]);
  await waitForClientRoute(page);
  for (const search of ["?lang=en", "?lang=ja&tag=agree", "?lang=ja&page=2", "?lang=ja&page=1", "?lang=ja&posted=7"]) {
    await page.evaluate(async path => {
      await (window as unknown as { __reactRouterDataRouter: { navigate(path: string): Promise<void> } }).__reactRouterDataRouter.navigate(path);
    }, `/t/${first}${search}`);
    await waitForClientRoute(page);
    await expect(page.locator(`#p-${first}`)).toBeVisible();
  }
  await expect.poll(() => responses.length).toBe(2);
  expect(reads[1]).toMatchObject({ internal: true, shown: "translation" });
  await page.evaluate(async id => {
    await (window as unknown as { __reactRouterDataRouter: { navigate(path: string): Promise<void> } }).__reactRouterDataRouter.navigate(`/t/${id}?lang=en&sl=en`);
  }, next);
  await expect(page.locator(`#p-${next} .longread`)).toHaveAttribute("lang", "en");
  await expect.poll(() => responses.length).toBe(3);
  expect(reads[2].internal).toBe(true);
  await page.evaluate(() => (window as unknown as { __reactRouterDataRouter: { revalidate(): void } }).__reactRouterDataRouter.revalidate());
  await waitForClientRoute(page);
  expect(responses).toEqual([200, 200, 200]);
  expect(reads).toHaveLength(3);
  await page.evaluate(() => { location.hash = "reply"; });
  await waitForClientRoute(page);
  expect(reads).toHaveLength(3);
  await page.evaluate(async path => {
    await (window as unknown as { __reactRouterDataRouter: { navigate(path: string): Promise<void> } }).__reactRouterDataRouter.navigate(path);
  }, `/t/${first}?lang=en`);
  await waitForClientRoute(page);
  expect(reads).toHaveLength(3);
});

test("hidden documents wait for visibility and prefetched HTML never reports a browser read", async ({ page }) => {
  const [, , hidden] = fixtures();
  const reads: unknown[] = [];
  await page.addInitScript(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
  });
  page.on("request", request => { if (request.method() === "POST" && request.url().includes("/translations") && request.postDataJSON()?.intent === "read") reads.push(request.postDataJSON()); });
  await page.goto("/?lang=en");
  await waitForClientRoute(page);
  expect(await page.evaluate(async id => (await fetch(`/t/${id}?lang=en`, { headers: { Purpose: "prefetch" } })).status, hidden)).toBe(200);
  expect(reads).toHaveLength(0);
  await page.goto(`/t/${hidden}?lang=en`);
  await waitForClientRoute(page);
  expect(reads).toHaveLength(0);
  const report = page.waitForResponse(response => response.request().method() === "POST" && response.request().postDataJSON()?.intent === "read");
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect((await report).status()).toBe(200);
  expect(reads).toHaveLength(1);
});

test("the first article after entering on a list without a referrer is internal", async ({ page }) => {
  const [, , , id] = fixtures();
  await page.goto("/?lang=en");
  await waitForClientRoute(page);
  const reads: Array<{ internal: boolean; referrerHost: string }> = [];
  page.on("request", request => { if (request.method() === "POST" && request.url().includes("/translations") && request.postDataJSON()?.intent === "read") reads.push(request.postDataJSON()); });
  const report = page.waitForResponse(response => response.request().method() === "POST" && response.request().postDataJSON()?.intent === "read");
  await page.evaluate(async topicId => {
    await (window as unknown as { __reactRouterDataRouter: { navigate(path: string): Promise<void> } }).__reactRouterDataRouter.navigate(`/t/${topicId}?lang=en&sl=en`);
  }, id);
  expect((await report).status()).toBe(200);
  expect(reads).toHaveLength(1);
  expect(reads[0]).toMatchObject({ internal: true, referrerHost: "" });
});

test("the first article opened from a village list keeps the external arrival host", async ({ page }) => {
  const [, , , id] = fixtures();
  await page.goto("/v/reading-counts-fixture?lang=en", { referer: "https://outside.example/private?q=terms" });
  await waitForClientRoute(page);
  const report = page.waitForResponse(response => {
    const request = response.request();
    return request.method() === "POST" && new URL(request.url()).pathname === `/t/${id}/translations` && request.postDataJSON()?.intent === "read";
  });
  await page.locator(`a[href="/t/${id}"], a[href^="/t/${id}?"]`).click();
  const response = await report;
  expect(response.status()).toBe(200);
  expect(response.request().postDataJSON()).toMatchObject({ internal: false, shared: false, referrerHost: "outside.example" });
});

test("keeps article-linked counts off public village lists", async ({ request }) => {
  const [, , , id] = fixtures();
  const response = await request.get("/v/reading-counts-fixture?lang=en");
  expect(response.status()).toBe(200);
  const html = await response.text();
  expect(html).toContain(`href="/t/${id}`);
  expect(html).not.toMatch(/918273|data-article-views/);
});

for (const scenario of ["wheel", "no input", "webdriver"] as const) {
  test(`article read confirmation with ${scenario}`, async ({ page }) => {
    const [id] = fixtures();
    if (scenario !== "webdriver") {
      await page.addInitScript(() => Object.defineProperty(navigator, "webdriver", { get: () => false }));
    }
    await page.clock.install();
    const confirmations: unknown[] = [];
    page.on("request", request => {
      if (request.method() !== "POST" || !request.url().includes("/translations")) return;
      const body = request.postDataJSON();
      if (body.intent === "confirm") confirmations.push(body);
    });
    const opening = page.waitForResponse(response => {
      const request = response.request();
      return request.method() === "POST" && request.url().includes("/translations") && request.postDataJSON()?.intent === "read";
    });
    await page.goto(`/t/${id}?lang=ja`);
    const result = await (await opening).json();
    expect(result).toMatchObject({ counted: true, confirmMark: expect.any(String) });
    expect(await page.evaluate(() => document.visibilityState)).toBe("visible");
    expect(await page.evaluate(() => navigator.webdriver)).toBe(scenario === "webdriver");
    if (scenario !== "no input") await page.mouse.wheel(0, 120);
    await page.clock.runFor(11_000);
    if (scenario === "wheel") {
      await expect.poll(() => confirmations.length).toBe(1);
      await page.mouse.wheel(0, 120);
    }
    await page.clock.runFor(11_000);
    expect(confirmations).toEqual(scenario === "wheel" ? [{ intent: "confirm", ids: [], mark: result.confirmMark }] : []);
  });
}

test("the end of the text is counted above the footnotes, but not when a footnote link leads there", async ({ page }) => {
  const id = fixtures()[4];
  const ends: unknown[] = [];
  page.on("request", request => {
    if (request.method() === "POST" && request.url().includes("/translations") && request.postDataJSON()?.intent === "end") ends.push(request.postDataJSON());
  });
  const opening = page.waitForResponse(response => {
    const request = response.request();
    return request.method() === "POST" && request.url().includes("/translations") && request.postDataJSON()?.intent === "read";
  });
  await page.goto(`/t/${id}?lang=ja`);
  const { endMark } = await (await opening).json();
  await waitForClientRoute(page);
  const body = page.locator("[data-reading-body]");
  const notes = body.locator("section[data-footnotes]");
  const afterPaint = () => page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 100)))));
  await expect(notes).not.toBeInViewport();
  await body.locator("a[data-footnote-ref]").click();
  await expect(notes).toBeInViewport();
  await afterPaint();
  expect(ends).toEqual([]);
  await page.goBack();
  await expect(notes).not.toBeInViewport();
  await notes.evaluate(element => scrollBy(0, element.getBoundingClientRect().top - innerHeight / 2));
  await expect.poll(() => ends).toEqual([{ intent: "end", ids: [], mark: endMark }]);
  await expect(body.locator("a[data-footnote-backref]")).not.toBeInViewport();
});
