import fs from "node:fs";
import path from "node:path";
import { expect, type Page } from "@playwright/test";
import { test } from "./editor-fixture";
import { captureScreenshot, formatMessage, messageTitleField, state, uiMessages, useMember, waitForFormReady } from "./helpers";
import { LANG_LABELS } from "../app/lib/languages";
import { formatTime } from "../app/lib/time-format";

const enabled = process.env.DRAFT_TRANSLATION_PREVIEW === "1";
const body = (page: Page) => page.locator("article [data-reading-body]").first();
const title = "A fern in the courtyard";
const text = "The fern grows under a sheltered window.";
test.use({ timezoneId: "Asia/Tokyo" });

async function openPreview(page: Page, member: string, input = text, javascript = true) {
  await useMember(page, `${member}@example.com`, "/t/new");
  const messages = await uiMessages(page);
  const form = page.locator("main form", { has: page.locator('textarea[name="body"]') });
  if (javascript) await waitForFormReady(form);
  await messageTitleField(page, messages).fill(title);
  await form.locator('textarea[name="body"]').fill(input);
  await page.getByRole("button", { name: messages.draft_save_and_preview, exact: true }).click();
  await expect(page).toHaveURL(/\/drafts\/\d+\/preview$/);
  return new URL(page.url()).pathname;
}

async function selectTranslation(page: Page) {
  const m = await uiMessages(page);
  await page.getByText(m.draft_translation_check, { exact: true }).click();
  await page.getByRole("link", { name: LANG_LABELS.fr, exact: true }).click();
  await expect(page).toHaveURL(/translation=fr/);
  await expect(page.getByText(formatMessage(m.draft_translation_check_selected, { language: m.language_name_fr }), { exact: true })).toBeVisible();
  return m;
}

async function evidence(page: Page, name: string) {
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await captureScreenshot(page, { path: `${name}-${width}.png`, animations: "disabled", fullPage: true }, "draft-translation-preview");
  }
}

test("an author checks a translation and publishes the displayed result", async ({ page, browser }, testInfo) => {
  test.skip(!enabled, "Draft translation disabled");
  const preview = await openPreview(page, "draft_check");
  await page.context().addCookies([{ name: "PARAGLIDE_LOCALE", value: "ja", url: state().baseURL }]);
  await page.reload();
  const m = await selectTranslation(page);
  const status = `${preview}/translation?translation=fr`;
  const before = await page.request.get(status);
  expect(before.headers()["cache-control"]).toBe("private, no-store");
  expect(await before.json()).toEqual({ state: "missing" });
  await evidence(page, "01-missing");
  const crossOrigin = await page.request.post(`${preview}?translation=fr&translationAction=request`, { headers: { Origin: "https://outside.example.test" }, form: { intent: "request" } });
  expect([400, 403]).toContain(crossOrigin.status());
  expect(await (await page.request.get(status)).json()).toEqual({ state: "missing" });
  const hold = path.join(state().dir, "fake-body-translation-hold");
  fs.writeFileSync(hold, text);
  try {
    const submitted = page.waitForResponse(res => res.request().method() === "POST" && res.url().includes("translationAction=request"));
    await page.getByRole("button", { name: m.draft_translation_request, exact: true }).click();
    expect((await submitted).status()).toBeLessThan(400);
    await expect.poll(async () => (await (await page.request.get(status)).json()).state).toBe("pending");
    await expect(page.getByRole("status").filter({ hasText: m.translation_article_long })).toBeVisible();
    await expect(body(page)).toHaveText(text);
    await evidence(page, "02-pending");
  } finally {
    fs.rmSync(hold, { force: true });
  }
  await expect(body(page)).toHaveAttribute("lang", "fr");
  await expect(page.locator("[data-reading-language]").getByRole("link", {
    name: formatMessage(m.label_from_lang_machine_engine, { lang: m.language_name_en, engine: m.engine_fake }), exact: true,
  })).toBeVisible();
  await evidence(page, "03-current");
  const terms = page.locator("#draft-translation-terms");
  await terms.getByText(m.draft_terms_label, { exact: true }).click();
  await terms.getByRole("textbox", { name: m.draft_terms_source }).fill("unknown");
  await terms.locator('input[name="term"]').fill("fougère");
  await terms.getByRole("button", { name: m.draft_terms_set, exact: true }).click();
  await expect(terms.getByRole("alert")).toHaveText(m.draft_terms_absent);
  await expect(terms.getByRole("textbox", { name: m.draft_terms_source })).toHaveValue("unknown");
  await expect(terms.locator('input[name="term"]')).toHaveValue("fougère");
  await evidence(page, "04a-term-error");
  await terms.getByRole("textbox", { name: m.draft_terms_source }).fill("fern");
  await terms.getByRole("button", { name: m.draft_terms_set, exact: true }).click();
  await expect(terms).toHaveAttribute("open", "");
  await expect(terms.getByText("fougère", { exact: true })).toBeVisible();
  await expect(body(page)).toHaveAttribute("lang", "en");
  await expect(page.getByRole("button", { name: m.draft_translation_again, exact: true })).toBeVisible();
  await evidence(page, "04-older-with-terms");
  await page.getByRole("link", { name: m.draft_translation_show_earlier, exact: true }).click();
  await expect(body(page)).toHaveAttribute("lang", "fr");
  await evidence(page, "04b-show-earlier");
  await page.getByRole("button", { name: m.draft_translation_again, exact: true }).click();
  await expect.poll(async () => (await (await page.request.get(status)).json()).state).toBe("current");
  const publishNotice = formatMessage(m.draft_translation_publish_notice, { language: m.language_name_fr });
  await expect(page.getByText(publishNotice, { exact: true })).toBeVisible();
  const beforeReport = await body(page).innerText();
  if (process.env.TRANSLATION_RETRY_MODEL) {
    const reports = page.locator("#draft-translation-reports");
    fs.writeFileSync(hold, text);
    try {
      await reports.getByRole("button", { name: m.report_button, exact: true }).click();
      await expect(reports.getByText(m.draft_report_retrying, { exact: true })).toBeVisible();
      await expect(body(page)).toHaveText(beforeReport);
      await expect(page.getByText(publishNotice, { exact: true })).toHaveCount(0);
      await evidence(page, "08a-report-retrying");
    } finally {
      fs.rmSync(hold, { force: true });
    }
    await expect(reports.getByText(m.report_notice_retried, { exact: true })).toBeVisible();
    await expect(body(page)).not.toHaveText(beforeReport);
    await evidence(page, "08b-report-retried");
    await reports.getByRole("link", { name: m.draft_report_show_previous, exact: true }).click();
    await expect(body(page)).toHaveText(beforeReport);
    await evidence(page, "08c-report-show-previous");
    await reports.getByRole("link", { name: m.show_translation, exact: true }).click();
    await reports.getByRole("button", { name: m.report_button, exact: true }).click();
    await expect(reports.getByText(m.draft_report_carry, { exact: true })).toBeVisible();
    const withdraw = reports.getByRole("button", { name: m.draft_report_withdraw_body, exact: true });
    await expect(withdraw).toBeVisible();
    await evidence(page, "08d-report-unresolved");
    await withdraw.click();
    await expect(reports.getByText(m.draft_report_carry, { exact: true })).toHaveCount(0);
  }
  const ready = await body(page).innerText();
  await page.getByRole("button", { name: m.draft_preview_publish }).click();
  await expect(page).toHaveURL(/\/t\/\d+/);
  await page.goto(`${new URL(page.url()).pathname}?lang=fr`);
  await expect(body(page)).toHaveText(ready);
  await expect(page.locator("[data-article-translation-waiting]")).toHaveCount(0);
  if (process.env.TRANSLATION_RETRY_MODEL) await expect(page.getByText((await uiMessages(page)).report_notice_retried, { exact: true })).toBeVisible();
  const published = new URL(page.url()).pathname;
  const reply = await page.request.post(published, {
    headers: { Origin: state().baseURL }, form: { intent: "draft", body: "A reply draft for this topic.", lang: "en" }, maxRedirects: 0,
  });
  expect(reply.status()).toBe(302);
  const replyPreview = `${reply.headers().location}/preview`;
  expect(replyPreview).toMatch(/^\/drafts\/\d+\/preview$/);
  expect((await page.request.get(`${replyPreview}/translation?translation=fr`)).status()).toBe(404);
  expect((await page.request.post(`${replyPreview}?translation=fr&translationAction=request`, {
    headers: { Origin: state().baseURL }, form: {},
  })).status()).toBe(404);
  const shownMessages = await uiMessages(page);
  const publishedTerms = page.getByText(shownMessages.author_translation_terms, { exact: true });
  await publishedTerms.click();
  await expect(page.getByText("fougère", { exact: true })).toBeVisible();
  await evidence(page, "07-published-terms");
  await page.getByRole("link", { name: shownMessages.show_original, exact: true }).click();
  await expect(publishedTerms).toHaveCount(0);
  if (testInfo.config.metadata.publicReading) {
    const reader = await browser.newContext({ baseURL: state().baseURL, ignoreHTTPSErrors: true });
    try {
      const guest = await reader.newPage();
      await guest.goto(`${published}?lang=fr`);
      const gm = await uiMessages(guest);
      await expect(guest.getByText(gm.author_translation_terms, { exact: true })).toBeVisible();
    } finally {
      await reader.close();
    }
  }
});

test("a native form can request and refresh a draft translation", async ({ browser }) => {
  test.skip(!enabled, "Draft translation disabled");
  const context = await browser.newContext({ baseURL: state().baseURL, ignoreHTTPSErrors: true, javaScriptEnabled: false });
  try {
    const page = await context.newPage();
    const preview = await openPreview(page, "draft_check_native", "A leaf pressed inside a notebook.", false);
    const m = await selectTranslation(page);
    const terms = page.locator("#draft-translation-terms");
    await terms.getByText(m.draft_terms_label, { exact: true }).click();
    await terms.getByRole("textbox", { name: m.draft_terms_source }).fill("leaf");
    await terms.locator('input[name="term"]').fill("feuille");
    await terms.getByRole("button", { name: m.draft_terms_set, exact: true }).click();
    await expect(terms.getByText("feuille", { exact: true })).toBeVisible();
    const stale = await context.newPage();
    await stale.goto(page.url());
    const previous = stale.locator("#draft-translation-terms");
    await expect(previous.getByText("feuille", { exact: true })).toBeVisible();
    await terms.getByRole("textbox", { name: m.draft_terms_source }).fill("leaf");
    await terms.locator('input[name="term"]').fill("feuille verte");
    await terms.getByRole("button", { name: m.draft_terms_set, exact: true }).click();
    await expect(terms.getByText("feuille verte", { exact: true })).toBeVisible();
    await previous.getByRole("button", { name: `${m.draft_terms_remove} leaf`, exact: true }).click();
    await expect(previous.getByRole("alert")).toHaveText(m.draft_terms_conflict);
    await expect(previous.getByText("feuille verte", { exact: true })).toBeVisible();
    await stale.close();
    await page.getByRole("button", { name: m.draft_translation_request, exact: true }).click();
    await expect.poll(async () => (await (await page.request.get(`${preview}/translation?translation=fr`)).json()).state).toBe("current");
    const refresh = page.getByRole("link", { name: m.draft_translation_refresh, exact: true });
    if (await refresh.isVisible()) await refresh.click();
    await expect(body(page)).toHaveAttribute("lang", "fr");
    await page.getByRole("link", { name: m.show_original, exact: true }).click();
    await expect(body(page)).toHaveAttribute("lang", "en");
    await page.getByRole("link", { name: m.show_translation, exact: true }).click();
    await expect(body(page)).toHaveAttribute("lang", "fr");
  } finally {
    await context.close();
  }
});

test("draft translation endpoints hide missing and other members' drafts", async ({ page }) => {
  const preview = await openPreview(page, "draft_check_boundary");
  const m = await uiMessages(page);
  const status = (target: string) => page.request.get(`${target}/translation?translation=fr`);
  const request = (target: string) => page.request.post(`${target}?translation=fr&translationAction=request`, { headers: { Origin: state().baseURL }, form: { intent: "request" } });
  if (!enabled) {
    await expect(page.getByText(m.draft_translation_check, { exact: true })).toHaveCount(0);
    expect((await status(preview)).status()).toBe(404);
    expect((await request(preview)).status()).toBe(404);
  }
  await useMember(page, "draft_check_visitor@example.com");
  for (const draft of [preview, "/drafts/999999999/preview"]) {
    for (const response of [await status(draft), await request(draft)]) {
      expect(response.status()).toBe(404);
      expect(response.headers()["cache-control"]).toBe("private, no-store");
    }
    expect((await page.request.get(draft)).status()).toBe(404);
    for (const [action, form] of [
      ["set-term", { source: "fern", term: "fougère" }],
      ["remove-term", { source: "fern" }],
      ["report", { intent: "report", field: "body" }],
      ["report", { intent: "withdraw", field: "body", reportId: "1" }],
    ] as const) {
      const response = await page.request.post(`${draft}?translation=fr&translationAction=${action}`, {
        headers: { Origin: state().baseURL }, form,
      });
      expect(response.status()).toBe(404);
      expect(response.headers()["cache-control"]).toBe("private, no-store");
    }
  }
});

test("shows a translation failure and the time when the request limit resets", async ({ page }) => {
  test.skip(!enabled, "Draft translation disabled");
  const original = "A paper lantern on a distant balcony.";
  const preview = await openPreview(page, "draft_check_limited", original);
  await page.context().addCookies([{ name: "PARAGLIDE_LOCALE", value: "ja", url: state().baseURL }]);
  await page.reload();
  const m = await selectTranslation(page);
  const failure = path.join(state().dir, "fake-body-translation-failure");
  fs.writeFileSync(failure, original);
  try {
    await page.getByRole("button", { name: m.draft_translation_request, exact: true }).click();
    await expect(page.getByText(m.translation_unavailable, { exact: true })).toBeVisible();
    await evidence(page, "05-failed");
  } finally {
    fs.rmSync(failure, { force: true });
  }
  for (const lang of ["ja", "de", "vi", "es"]) {
    const response = await page.request.post(`${preview}?translation=${lang}&translationAction=request`, {
      headers: { Origin: state().baseURL }, form: { intent: "request" }, maxRedirects: 0,
    });
    expect(response.status()).toBe(303);
  }
  for (const lang of ["fr", "ko"]) {
    await page.goto(`${preview}?translation=${lang}`);
    for (const label of [m.draft_translation_request, m.draft_translation_again, m.draft_translation_retry]) {
      await expect(page.getByRole("button", { name: label, exact: true })).toHaveCount(0);
    }
    const time = page.getByRole("status").locator("time");
    const iso = await time.getAttribute("datetime");
    expect(iso).toBeTruthy();
    const local = formatTime(iso!, { now: new Date(), timeZone: "Asia/Tokyo", locale: "ja", style: "stamp" });
    await expect(time).toHaveText(formatMessage(m.draft_translation_limit, { time: local.text }));
    await expect(body(page)).toHaveText(original);
  }
  expect(await (await page.request.get(page.url())).text()).toContain("UTC");
  await evidence(page, "06-rate-limit");
});
