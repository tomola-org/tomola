import fs from "node:fs";
import path from "node:path";
import { expect, type Page } from "@playwright/test";
import { test } from "./editor-fixture";
import { LANG_LABELS } from "../app/lib/languages";
import { captureScreenshot, waitForClientRoute, useMember, clientHeaders, enMessages as en, jaMessages as ja, openUserMenu, state  } from "./helpers";

type Messages = typeof en;

async function controls(page: Page, messages: Messages, area = false) {
  const order = page.getByRole("navigation", { name: messages.home_order_label, exact: true });
  const filter = page.getByRole("navigation", { name: messages.list_filter_label, exact: true });
  if (!area) {
    const summary = page.locator(`summary:is([aria-label="${messages.home_filter_label}"], [aria-label^="${messages.filter_prefix}"])`);
    await expect(summary).toHaveText(messages.home_filter_label);
    await expect(page.locator("main .more-info")).toHaveCount(0);
    await expect(summary).toHaveAccessibleName(messages.home_filter_label);
    await summary.click();
  }
  await expect(filter).toBeVisible();
  await expect(filter).not.toContainText(messages.filter_prefix);
  await expect(order).toBeVisible();
  await expect(order).not.toContainText(messages.home_order_label);
  await expect(order.locator('[aria-current="page"]')).toHaveCount(1);
  await expect(filter.locator('[aria-current="true"]')).toHaveCount(1);
  if (!area) await page.locator(`summary:is([aria-label="${messages.home_filter_label}"], [aria-label^="${messages.filter_prefix}"])`).click();
  const languages = page.getByRole("navigation", { name: messages.home_origlang_label, exact: true });
  if (area) {
    await page.locator("summary:has(h1)").click();
    await expect(languages).toBeVisible();
    await expect(languages).not.toContainText(messages.home_origlang_label);
    await expect(languages.getByRole("link", { name: LANG_LABELS.ja, exact: true })).toHaveAttribute("aria-current", "page");
    await expect(languages.getByRole("link", { name: messages.home_filter_all, exact: true })).toHaveAttribute("href", "/");
    await page.locator("summary:has(h1)").click();
  } else {
    await expect(languages).toHaveCount(0);
  }
}

async function expectHomeAiLayout(page: Page, messages: Messages) {
  const order = page.getByRole("navigation", { name: messages.home_order_label, exact: true });
  const ai = page.getByRole("button", { name: messages.open_in_ai, exact: true });
  const menu = page.getByRole("button", { name: messages.open_in_ai_menu, exact: true });
  await expect(ai).toBeVisible();
  await expect(menu).toBeVisible();
  const row = (await order.locator("..").boundingBox())!;
  const primary = (await ai.boundingBox())!;
  const more = (await menu.boundingBox())!;
  expect(Math.abs(more.x + more.width - row.x - row.width)).toBeLessThan(1);
  expect(more.y).toBe(primary.y);
  if (page.viewportSize()?.width === 1280) {
    const sorting = (await order.boundingBox())!;
    expect(primary.y < sorting.y + sorting.height && sorting.y < primary.y + primary.height).toBe(true);
  }
}

async function evidence(page: Page, name: string, messages: Messages) {
  const directory = path.join(process.cwd(), ".data", "home-controls");
  fs.mkdirSync(directory, { recursive: true });
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name} at ${width}px`).toBe(true);
    if (new URL(page.url()).pathname === "/") await expectHomeAiLayout(page, messages);
    const navigations = page.getByRole("navigation", { name: messages.home_order_label, exact: true })
      .or(page.getByRole("navigation", { name: messages.list_filter_label, exact: true }))
      .or(page.getByRole("navigation", { name: messages.home_origlang_label, exact: true }));
    const heights = await navigations.locator("a:visible").evaluateAll(links => links.map(link => link.getBoundingClientRect().height));
    for (const height of heights) expect(height).toBeGreaterThanOrEqual(24);
    await captureScreenshot(page, { path: path.join(directory, `${name}-${width}.png`), animations: "disabled" }, "e2e-home-controls");
  }
}

test("home and language lists retain accessible controls for public readers", async ({ browser }) => {

  for (const [locale, messages, ip] of [["en-US", en, "192.0.2.220"], ["ja-JP", ja, "192.0.2.221"]] as const) {
    const context = await browser.newContext({ locale, extraHTTPHeaders: clientHeaders(ip) });
    try {
      const page = await context.newPage();
      for (const url of ["/", "/a/ja"]) {
        await page.goto(url);
        await controls(page, messages, url.startsWith("/a/"));
        for (const width of [390, 1280]) {
          await page.setViewportSize({ width, height: 900 });
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
          if (url === "/") await expectHomeAiLayout(page, messages);
          if (url === "/" && width === 390) {
            const order = page.getByRole("navigation", { name: messages.home_order_label, exact: true });
            const filter = page.locator(`summary:is([aria-label="${messages.home_filter_label}"], [aria-label^="${messages.filter_prefix}"])`);
            for (const [query, label] of [["", messages.home_filter_label], ["asks=1", messages.list_questions_only], ["long=1", messages.home_filter_long]]) {
              await page.goto(`/?${query}`);
              await waitForClientRoute(page);
              await expect(filter).toHaveText(label);
              await expect(page.locator("main .more-info")).toHaveCount(0);
              const a = (await order.boundingBox())!, b = (await filter.boundingBox())!;
              expect(a.x + a.width <= b.x || b.x + b.width <= a.x).toBe(true);
              expect(a.y < b.y + b.height && b.y < a.y + a.height).toBe(true);
              expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
              await filter.click();
              const options = page.getByRole("navigation", { name: messages.list_filter_label, exact: true });
              await expect(options.getByRole("link", { name: query ? label : messages.list_all_topics, exact: true })).toHaveAttribute("aria-current", "true");
            }
          }
        }
      }
    } finally { await context.close(); }
  }
});

test("member list controls work with keyboard and fit narrow and wide screens in both languages", async ({ browser }) => {
  test.setTimeout(180_000);
  const context = await browser.newContext({ extraHTTPHeaders: clientHeaders("192.0.2.222") });
  try {
    const page = await context.newPage();
    const invitation = JSON.parse(fs.readFileSync(path.join(state().dir, "home-controls-invite.json"), "utf8")) as string;
    await useMember(page, "home_controls@example.com");
    for (const [locale, messages] of [["en", en], ["ja", ja]] as const) {
      await page.goto("/");
      const current = await page.locator("html").getAttribute("lang");
      if (current !== locale) {
        const menu = await openUserMenu(page);
        await menu.getByRole("menuitem", { name: (current === "ja" ? ja : en).nav_language, exact: true }).click();
        await page.getByRole("menuitemradio", { name: LANG_LABELS[locale], exact: true }).click();
        await expect(page.locator("html")).toHaveAttribute("lang", locale);
      }
      for (const url of ["/", "/a/ja", "/following", "/latest"]) {
        await page.goto(url);
        await waitForClientRoute(page);
        if (url === "/" || url.startsWith("/a/")) await controls(page, messages, url.startsWith("/a/"));
        else await expect(page.getByRole("navigation", { name: messages.list_filter_label, exact: true })).toBeVisible();
        await evidence(page, `${url === "/" ? "home" : url.slice(1).replaceAll("/", "-")}-${locale}`, messages);
      }
      await page.goto(`/?page=2&lang=${locale}`);
      const order = page.getByRole("navigation", { name: messages.home_order_label, exact: true });
      await order.getByRole("link", { name: messages.home_order_created, exact: true }).focus();
      await page.keyboard.press("Tab");
      await expect(order.getByRole("link", { name: messages.home_order_activity, exact: true })).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(new URL(`/?lang=${locale}&order=activity`, state().baseURL).href);
      await waitForClientRoute(page);
      const filter = page.getByRole("navigation", { name: messages.list_filter_label, exact: true });
      const summary = page.locator(`summary:is([aria-label="${messages.home_filter_label}"], [aria-label^="${messages.filter_prefix}"])`);
      const filterLabel = (label: string) => label;
      await expect(order.getByRole("link", { name: messages.home_order_activity, exact: true })).toHaveAttribute("aria-current", "page");
      await summary.click();
      await filter.getByRole("link", { name: messages.home_filter_long, exact: true }).click();
      await expect(page).toHaveURL(new URL(`/?lang=${locale}&order=activity&long=1`, state().baseURL).href);
      await waitForClientRoute(page);
      await expect(summary).toHaveText(filterLabel(messages.home_filter_long));
      await summary.click();
      await expect(filter.getByRole("link", { name: messages.home_filter_long, exact: true })).toHaveAttribute("aria-current", "true");
      await filter.getByRole("link", { name: messages.list_questions_only, exact: true }).click();
      await expect(page).toHaveURL(new URL(`/?lang=${locale}&order=activity&asks=1`, state().baseURL).href);
      await waitForClientRoute(page);
      await expect(summary).toHaveText(filterLabel(messages.list_questions_only));
      await summary.click();
      await filter.getByRole("link", { name: messages.list_all_topics, exact: true }).click();
      await expect(page).toHaveURL(new URL(`/?lang=${locale}&order=activity`, state().baseURL).href);
      await waitForClientRoute(page);
      await expect(summary).toHaveText(filterLabel(messages.home_filter_label));
    }
  } finally { await context.close(); }
});

test("floating list controls respect keyboard handling, native toggles and link destinations", async ({ page }) => {
  await useMember(page, "home_controls_menu@example.com");
  for (const area of [false, true]) {
    await page.goto(area ? "/a/ja" : "/");
    await waitForClientRoute(page);
    const summary = page.locator(area ? "summary:has(h1)" : `summary[aria-label="${en.home_filter_label}"]`);
    const details = summary.locator("..");
    const current = details.locator("a[aria-current]");
    const outside = page.locator('header input[type="search"]');
    if (area) {
      const expanded = page.getByRole("navigation", { name: en.list_filter_label });
      await expect(expanded).toBeVisible();
      expect(await expanded.evaluate(node => node.closest("details") === null)).toBe(true);
    }
    await summary.click();
    await expect(current).toBeVisible();
    await summary.click();
    await expect(details).not.toHaveAttribute("open");
    await summary.click();
    await outside.click();
    await expect(details).not.toHaveAttribute("open");
    await expect(outside).toBeFocused();
    await summary.click();
    await current.focus();
    await current.evaluate(link => {
      for (const extra of [{ isComposing: true }, { keyCode: 229 }, {}]) {
        const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape", ...extra });
        if (!Object.keys(extra).length) event.preventDefault();
        link.dispatchEvent(event);
      }
    });
    await expect(current).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(details).not.toHaveAttribute("open");
    await expect(summary).toBeFocused();
    await summary.click();
    await current.evaluate(link => {
      link.addEventListener("click", event => event.preventDefault(), { once: true });
      (link as HTMLElement).click();
    });
    await expect(current).toBeVisible();
    const tab = page.context().waitForEvent("page");
    await current.click({ modifiers: ["ControlOrMeta"] });
    await (await tab).close();
    await expect(current).toBeVisible();
    await current.press("Enter");
    await waitForClientRoute(page);
    await expect(details).not.toHaveAttribute("open");
    await expect(summary).toBeFocused();
    await summary.click();
    await current.click();
    await expect(details).not.toHaveAttribute("open");
    await page.setViewportSize({ width: 390, height: 844 });
    await summary.click();
    const drawer = page.locator("[data-navigation-drawer]");
    await drawer.locator("summary").click();
    await expect(details).not.toHaveAttribute("open");
    await expect(drawer).toHaveAttribute("open");
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 1280, height: 800 });
    await summary.click();
    if (area) {
      await details.locator('a[href="/a/en"]').click();
      await expect(page).toHaveURL(/\/a\/en$/);
    } else {
      await details.getByRole("link", { name: en.list_questions_only }).click();
      await expect(page).toHaveURL(/\?asks=1$/);
    }
  }
});

test("native list disclosures still navigate without scripts", async ({ browser }) => {
  const native = await browser.newPage({ javaScriptEnabled: false, locale: "en-US" });
  try {
    await useMember(native, "home_controls_menu@example.com");
    await native.locator(`summary[aria-label="${en.home_filter_label}"]`).click();
    await native.getByRole("link", { name: en.list_questions_only, exact: true }).click();
    await expect(native).toHaveURL(/\?asks=1$/);
    await native.goto("/a/ja");
    await native.locator("summary:has(h1)").click();
    await native.locator('main details a[href="/a/en"]').click();
    await expect(native).toHaveURL(/\/a\/en$/);
  } finally { await native.close(); }
});
