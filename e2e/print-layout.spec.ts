import fs from "node:fs";
import path from "node:path";
import { expect, type Page } from "@playwright/test";
import { test } from "./editor-fixture";
import { enMessages as en, state, useMember, waitForHydration } from "./helpers";

test.use({ timezoneId: "UTC" });

async function contrast(page: Page) {
  return page.locator("[data-reading-body] p").first().evaluate(paragraph => {
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d", { willReadFrequently: true })!;
    const brightness = (color: string) => {
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      const [red, green, blue] = context.getImageData(0, 0, 1, 1).data;
      return red * .2126 + green * .7152 + blue * .0722;
    };
    return brightness(getComputedStyle(document.body).backgroundColor) - brightness(getComputedStyle(paragraph).color);
  });
}

test("reading pages print the text and replies with a light palette and prepare lazy images", async ({ page }) => {
  const { topicId, replyId, branchId } = JSON.parse(fs.readFileSync(path.join(state().dir, "print-layout.json"), "utf8"));
  const original = `/t/${topicId}?lang=ja`;
  const translated = `/t/${topicId}?lang=en`;
  await page.setViewportSize({ width: 390, height: 700 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto(original);
  await waitForHydration(page);
  const address = page.locator(".reading-print-address");
  const topic = page.locator(`#p-${topicId}`);
  const reply = page.locator(`#c-${replyId}`);
  const guestControls = page.locator(".guest-header-links, .guest-header-account");
  const actions = page.locator(".reading-inline-actions");
  const actionMenu = page.locator(".reading-action-menu");
  const folded = topic.locator(".longread details");
  const images = page.locator(".reading-column .longread img");
  const answer = page.locator("[data-nushi-answer]");
  const readings = answer.locator("[data-nushi-readings]");
  const quotes = answer.locator("[data-nushi-quotes]");
  const updated = topic.locator("[data-article-updated]");
  const printUpdated = topic.locator("[data-reading-byline] [data-print-updated]");
  const printUpdatedTime = printUpdated.locator("time");
  await expect(guestControls.first()).toBeVisible();
  await expect(page.locator(".guest-header-account a[href*='/login']")).toBeVisible();
  await expect(actions.first()).toBeVisible();
  await expect(actions.last()).toBeVisible();
  await expect(actionMenu).toBeVisible();
  await expect(page.locator(".reading-toc")).toBeVisible();
  await expect(page.locator("#reply")).toBeVisible();
  await expect(page.locator("#related")).toBeVisible();
  await expect(page.locator("body > footer")).toBeVisible();
  await expect(address).toBeHidden();
  await expect(folded).toHaveJSProperty("open", false);
  await expect(images).toHaveCount(3);
  await expect(page.locator(".reading-column .longread img[loading=lazy]")).toHaveCount(3);
  await expect(answer.locator("[data-nushi-excerpt]")).toBeVisible();
  await expect(readings).toHaveJSProperty("open", false);
  await expect(quotes).toHaveJSProperty("open", false);
  await expect(updated).toBeVisible();
  await expect(printUpdated).toBeHidden();
  const editedAt = (await updated.locator("time").getAttribute("datetime"))!;
  const updatedYear = new Date(editedAt).getUTCFullYear().toString();
  expect(await images.evaluateAll(nodes => nodes.some(node => !(node as HTMLImageElement).naturalWidth))).toBe(true);
  expect(await contrast(page)).toBeLessThan(0);

  await page.emulateMedia({ media: "print" });
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 700 });
    const hidden = page.locator(".site-header > :not(.logo), .site-navigation, .reading-inline-actions, .reading-action-menu, .reading-lang-menu, .reading-toc, .reading-toc-sidebar, [data-article-actions], [data-article-views], [data-reply-actions], #reply, #related, [data-topic-continuation], body > footer");
    expect(await hidden.evaluateAll(nodes => nodes.filter(node => node.checkVisibility()).map(node => node.outerHTML.slice(0, 120)))).toEqual([]);
    expect(await page.evaluate(() => Array.from(document.body.querySelectorAll("*"))
      .filter(node => node.checkVisibility({ checkVisibilityCSS: true }) && getComputedStyle(node).position === "fixed")
      .map(node => node.outerHTML.slice(0, 120)))).toEqual([]);
    await expect(page.locator(".guest-header .logo")).toHaveText("tomola");
    await expect(page.locator(".guest-header .logo")).toBeVisible();
    await expect(topic.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(topic.locator(".article-author")).toBeVisible();
    await expect(topic.getByRole("heading", { name: "観測と式" })).toBeVisible();
    await expect(reply.locator(`#reply-meta-${replyId}`)).toBeVisible();
    await expect(reply.locator(".longread")).toBeVisible();
    await expect(page.locator(`[data-reply-branch="${replyId}"] #c-${branchId} .longread`)).toBeVisible();
    await expect(printUpdated).toBeVisible();
    await expect(printUpdatedTime).toHaveAttribute("datetime", editedAt);
    await expect(printUpdatedTime).toContainText(updatedYear);
    await expect(updated).toBeHidden();
    await expect(topic.locator("[data-article-details]")).toBeHidden();
    expect(await topic.locator("[data-article-end]").evaluate(end => end.checkVisibility())).toBe(false);
    await expect(answer.locator("[data-nushi-excerpt]")).toBeHidden();
    await expect(answer.locator("[data-nushi-about]")).toBeHidden();
    await expect(readings.locator(":scope > summary")).toBeHidden();
    await expect(quotes.locator(":scope > summary")).toBeHidden();
    await expect(readings.locator("p").last()).toBeVisible();
    await expect(readings.locator("[data-nushi-reference]").first()).toBeVisible();
    await expect(quotes.locator("blockquote").first()).toBeVisible();
    await expect(address).toBeVisible();
    await expect(address).toHaveText(new URL(original, page.url()).href);
    expect(await contrast(page)).toBeGreaterThan(0);
  }

  await page.evaluate(() => window.dispatchEvent(new Event("beforeprint")));
  await expect(folded).toHaveJSProperty("open", true);
  await expect.poll(() => images.evaluateAll(nodes => nodes.every(node => {
    const img = node as HTMLImageElement;
    return img.loading === "eager" && img.complete && img.naturalWidth > 0;
  }))).toBe(true);
  await page.evaluate(() => window.dispatchEvent(new Event("afterprint")));
  await expect(page.locator(".reading-column .longread img[loading=lazy]")).toHaveCount(3);
  await page.emulateMedia({ media: "screen", colorScheme: "light" });
  await expect(folded).toHaveJSProperty("open", false);
  await expect(folded.locator("summary")).toBeVisible();
  await folded.locator("summary").click();
  await expect(folded).toHaveJSProperty("open", true);
  await expect(address).toBeHidden();

  await useMember(page, "print_reader@example.com", "/settings");
  await waitForHydration(page);
  await page.getByRole("combobox", { name: en.settings_color_scheme, exact: true }).selectOption("dark");
  await expect(page.locator("#settings-appearance").getByRole("status")).toHaveText(en.settings_saved);
  await page.goto(translated);
  await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "dark");
  await expect(topic.locator("[data-reading-body]")).toHaveAttribute("lang", "en");
  await expect(updated).toBeVisible();
  await expect(printUpdated).toBeHidden();
  expect(await contrast(page)).toBeLessThan(0);
  await page.emulateMedia({ media: "print" });
  expect(await contrast(page)).toBeGreaterThan(0);
  await expect(address).toBeVisible();
  await expect(address).toHaveText(new URL(translated, page.url()).href);
  await expect(topic.locator("[data-reading-language]")).toContainText(en.language_name_ja);
  await expect(page.locator(`a[href="/t/${topicId}/ai-materials/edit"]`)).toBeHidden();
  await expect(page.locator(`a[href^="/t/${topicId}/ask?"]`)).toBeHidden();
  await expect(page.locator(`[data-article-details] a[href="/t/${topicId}/edit"]`)).toBeHidden();
  await expect(printUpdated).toBeVisible();
  await expect(printUpdatedTime).toHaveAttribute("datetime", editedAt);
  await expect(printUpdatedTime).toContainText(updatedYear);
  await expect(updated).toBeHidden();
  await expect(page.locator(".member-header .logo")).toBeVisible();
  await expect(page.locator(".member-header [data-member-menu-trigger]")).toBeHidden();

  await page.goto("/principles?lang=ja");
  await expect(page.locator("main h1")).toBeVisible();
  await expect(page.locator("main .longread").first()).toBeVisible();
  await expect(page.locator("main a[href='/languages']")).toBeHidden();
  await expect(page.locator("main > footer")).toBeHidden();
  await expect(address).toHaveCount(0);
});

test("printing reveals the text in a collapsed reply branch", async ({ page }) => {
  const { topicId, rootA, a }: { topicId: number; rootA: number; a: number[] } = JSON.parse(fs.readFileSync(path.join(state().dir, "reply-branches.json"), "utf8"));
  await page.goto(`/t/${topicId}?lang=en`);
  const branch = page.locator(`[data-reply-branch="${rootA}"] [data-reply-tail]`);
  const lastReply = branch.locator(`#c-${a.at(-1)} .longread`);
  await expect(branch).toHaveJSProperty("open", false);
  await expect(lastReply).toBeHidden();
  await page.emulateMedia({ media: "print" });
  await expect(page.locator(`#p-${topicId} [data-reading-byline] [data-print-updated]`)).toHaveCount(0);
  await expect(lastReply).toBeVisible();
  await expect(branch.locator(":scope > summary")).toBeHidden();
});
