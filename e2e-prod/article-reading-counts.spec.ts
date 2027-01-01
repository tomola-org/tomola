import fs from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";
import { ARTICLE_AUTHOR, ARTICLE_OPERATOR, ARTICLE_RESTRICTED, ARTICLE_SUSPENDED, ARTICLE_UNCONSENTED, articleCounts } from "./article-reading-fixtures";
import { expect, state, test, useMember, waitForClientRoute, watchCsp } from "./helpers";
import { enMessages as en } from "../e2e/helpers";

const fixture = () => JSON.parse(fs.readFileSync(path.join(state().dir, "article-reading.json"), "utf8")) as { id: number; longId: number };
const storageKey = "tomola:read-dedupe:v1";

test("serves article counts only in eligible member HTML and single-fetch data", async ({ browser, baseURL }) => {
  const { id } = fixture();
  const article = `/t/${id}`;
  const leaked = new RegExp(`(?:${articleCounts.total}|${articleCounts.translated}|data-article-views)`);
  const anonymous = await browser.newContext({ baseURL });
  try {
    for (const suffix of ["", ".data"]) {
      const response = await anonymous.request.get(article + suffix, { maxRedirects: 0 });
      if (process.env.PUBLIC_READING === "1") {
        expect(response.status()).toBe(200);
        expect(response.headers()["cache-control"]).toContain("private");
      }
      const body = await response.text();
      expect(body).not.toMatch(leaked);
      if (suffix === "" && process.env.PUBLIC_READING === "1") expect(body).toContain('property="og:title"');
    }
  } finally { await anonymous.close(); }

  for (const email of [ARTICLE_AUTHOR, ARTICLE_SUSPENDED, ARTICLE_UNCONSENTED, ARTICLE_RESTRICTED]) {
    const context = await browser.newContext({ baseURL, javaScriptEnabled: false });
    try {
      const page = await context.newPage();
      const prepared = JSON.parse(fs.readFileSync(path.join(state().dir, "members", email + ".json"), "utf8"));
      await context.setStorageState(prepared);
      const eligible = email === ARTICLE_AUTHOR;
      for (const suffix of ["", ".data"]) {
        const response = await context.request.get(article + suffix);
        expect(response.status(), `${email} ${suffix}`).toBe(200);
        expect(response.headers()["cache-control"]).toContain("private");
        const body = await response.text();
        if (eligible) expect(body).toContain(String(articleCounts.translated));
        else expect(body).not.toMatch(leaked);
      }
      if (eligible) {
        await page.goto(article);
        await expect(page.locator("[data-article-views]")).toContainText(String(articleCounts.total));
        await expect(page.locator("[data-article-views]")).toContainText("UTC");
        await expect(page.locator("[data-article-views]")).toContainText(en.article_views_help);
        for (const route of ["/", "/a/ja", "/following", "/u/article_read_author", article + ".md", article + ".txt"]) {
          const response = await context.request.get(route);
          expect(response.status(), route).toBe(200);
          const body = await response.text();
          expect(body, route).not.toMatch(leaked);
          if (route.startsWith("/u/")) expect(body).toContain("data-read-language-count");
        }
        expect((await context.request.get("/admin/metrics")).status()).toBe(404);
      } else {
        await page.goto(article);
        await expect(page.locator("[data-reading-body]")).toBeVisible();
        await expect(page.locator("[data-article-views]")).toHaveCount(0);
      }
    } finally { await context.close(); }
  }
});

function watchReading(page: Page, article: string) {
  const ends: string[] = [];
  const reads: Array<{ shown: string; mark?: string }> = [];
  page.on("request", request => {
    if (request.method() === "POST" && new URL(request.url()).pathname === article + "/translations") {
      const body = request.postDataJSON();
      if (body.intent === "read") reads.push(body);
      if (body.intent === "end") ends.push(body.mark);
    }
  });
  const report = (intent = "read") => page.waitForResponse(response => response.request().method() === "POST" &&
    new URL(response.url()).pathname === article + "/translations" && response.request().postDataJSON()?.intent === intent);
  return { ends, reads, report };
}

test("counts the initial translation and the client-side source switch once across reloads", async ({ page }) => {
  const { id } = fixture();
  const article = `/t/${id}`;
  await useMember(page, ARTICLE_OPERATOR);
  const { ends, reads, report } = watchReading(page, article);
  const initial = report();
  const firstEnd = report("end");
  await page.goto(`${article}?lang=en&tr=${id}`);
  const translation = await (await initial).json();
  expect(translation.counted).toBe(true);
  await page.locator("[data-reading-body]").scrollIntoViewIfNeeded();
  expect(await (await firstEnd).json()).toEqual({ ok: true });
  await waitForClientRoute(page);
  await expect.poll(() => page.evaluate(key => sessionStorage.getItem(key), storageKey)).toContain(`${article}:en:tr`);
  const toggle = report();
  const secondEnd = report("end");
  await page.getByRole("link", { name: en.show_original, exact: true }).click();
  const original = await (await toggle).json();
  expect(original.counted).toBe(true);
  await page.locator("[data-reading-body]").scrollIntoViewIfNeeded();
  expect(await (await secondEnd).json()).toEqual({ ok: true });
  await expect(page.locator("[data-reading-body]")).toHaveAttribute("lang", "ja");
  expect(reads[0]).toMatchObject({ shown: "translation", mark: expect.any(String) });
  expect(reads[1]).toMatchObject({ shown: "original" });
  expect(reads[1].mark).toBeUndefined();
  await expect.poll(() => page.evaluate(key => sessionStorage.getItem(key), storageKey)).toContain(`${article}:ja:orig`);
  await page.locator(".reading-lang-menu summary").click();
  await page.locator(".reading-lang-menu").getByRole("link", { name: "English", exact: true }).click();
  await expect(page.locator("[data-reading-body]")).toHaveAttribute("lang", "en");
  await page.reload();
  await waitForClientRoute(page);
  await expect(page.locator("[data-article-views]")).toContainText(String(articleCounts.total + 2));
  expect(reads).toHaveLength(2);
  expect(ends).toEqual([translation.endMark, original.endMark]);

  const stats = await page.request.get("/stats.md?lang=en");
  expect(await stats.text()).toContain(en.stats_reading_cumulative);
  await page.goto("/stats?lang=en");
  await expect(page.getByRole("heading", { level: 3, name: en.stats_reading_cumulative, exact: true })).toBeVisible();
  const csp = await watchCsp(page);
  const metrics = await page.goto("/admin/metrics");
  expect(metrics?.headers()["content-security-policy"]).toContain("'nonce-");
  await waitForClientRoute(page);
  const region = page.getByRole("region", { name: en.metrics_article_reading_title });
  await expect(region.getByRole("heading", { name: en.metrics_article_reading_concentration_title })).toBeVisible();
  await expect(region.getByText(en.metrics_article_reading_coverage.split("{coverage}")[0])).toHaveText(/[\d,]+ \/ [\d,]+ \(\d+\.\d%\)$/);
  const [withheldPrefix, withheldSuffix] = en.metrics_article_reading_concentration_unavailable.split("{readArticles}");
  // Anchored: the coverage line above contains the same words.
  await expect(region.getByText(new RegExp(`^${withheldPrefix}`))).toContainText(withheldSuffix);
  const villages = region.getByRole("table", { name: en.metrics_article_reading_villages_title });
  if (process.env.E2E_VILLAGES === "1") {
    await region.getByRole("heading", { name: en.metrics_article_reading_villages_title }).click();
    const personal = villages.getByRole("row").filter({ hasText: en.metrics_article_reading_personal_villages });
    await expect(personal.getByRole("cell").nth(1).locator("span").last()).toHaveText((articleCounts.total + 2).toLocaleString("en-US"));
    await expect(personal.getByRole("link")).toHaveCount(0);
  } else {
    await expect(region.getByRole("heading", { name: en.metrics_article_reading_villages_title })).toHaveCount(0);
  }
  await region.getByRole("heading", { name: en.metrics_article_reading_top_title }).click();
  const operatorTable = region.getByRole("table", { name: en.metrics_article_reading_top_title });
  await expect(operatorTable.getByRole("columnheader", { name: en.metrics_article_reading_translated, exact: true })).toBeVisible();
  const row = operatorTable.getByRole("row").filter({ has: page.getByRole("link", { name: "Article count browser fixture" }) });
  await expect(row.getByRole("cell").nth(4).locator("span").last()).toHaveText("3");
  await expect(row.getByRole("cell").first().locator("span").last()).toHaveText((articleCounts.total + 2).toLocaleString("en-US"));
  expect(csp).toEqual({ violations: [], pageErrors: [], hydrationWarnings: [] });
});

test("reports a counted long article's end only once when its last paragraph enters the viewport", async ({ page }) => {
  const article = `/t/${fixture().longId}`;
  await useMember(page, ARTICLE_OPERATOR);
  const { ends, report } = watchReading(page, article);
  const read = report();
  await page.goto(`${article}?lang=en`);
  const view = await (await read).json();
  expect(view).toMatchObject({ counted: true, endMark: expect.any(String) });
  await expect.poll(() => page.evaluate(key => sessionStorage.getItem(key), storageKey)).toContain(`${article}:en:orig`);

  // Scroll by the content itself so a misplaced observation target cannot guide the test.
  const paragraphs = page.locator("[data-reading-body] p");
  const show = async (part: "first" | "last") => {
    const paragraph = paragraphs[part]();
    await paragraph.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
    await expect(paragraph).toBeInViewport({ ratio: 1 });
    await waitForClientRoute(page);
  };
  await show("first");
  await expect(paragraphs.last()).not.toBeInViewport();
  await page.waitForLoadState("networkidle");
  expect(ends).toEqual([]);

  const end = report("end");
  await show("last");
  expect(await (await end).json()).toEqual({ ok: true });
  await show("first");
  await show("last");
  expect(ends).toEqual([view.endMark]);
});

test("does not report a visible end for an author's uncounted view", async ({ page }) => {
  const article = `/t/${fixture().id}`;
  await useMember(page, ARTICLE_AUTHOR);
  const { ends, report } = watchReading(page, article);
  const read = report();
  await page.goto(`${article}?lang=ja`);
  expect(await (await read).json()).toMatchObject({ counted: false });
  await waitForClientRoute(page);
  await page.locator("[data-reading-body]").scrollIntoViewIfNeeded();
  await expect(page.locator("[data-reading-body]")).toBeInViewport({ ratio: 1 });
  await page.waitForLoadState("networkidle");
  expect(ends).toEqual([]);
});

test("opens daily operator counts without JavaScript at a narrow viewport", async ({ browser, baseURL }) => {
  const { id } = fixture();
  const context = await browser.newContext({
    baseURL, javaScriptEnabled: false, viewport: { width: 320, height: 650 },
    storageState: path.join(state().dir, "members", ARTICLE_OPERATOR + ".json"),
  });
  try {
    const page = await context.newPage();
    const fits = async () => expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    await page.goto("/admin/metrics/articles?range=7");
    await page.locator('main input[name="q"]').fill(`#${id}`);
    await page.locator('main select[name="order"]').selectOption("least");
    await page.locator('main button[type="submit"]').click();
    await page.waitForURL(url => url.searchParams.get("q") === `#${id}`);
    await fits();
    await page.locator(`main a[href*="article=${id}"]`).click();
    await page.waitForURL(url => url.searchParams.get("article") === String(id));
    await expect(page.locator("main tbody tr")).toHaveCount(7);
    await fits();
  } finally { await context.close(); }
});
