import fs from "node:fs";
import path from "node:path";
import type { Browser, Page } from "@playwright/test";
import { captureScreenshot, clientHeaders, enMessages as en, jaMessages as ja, loginCodeFor, uiMessages, waitForHydration } from "../e2e/helpers";
import { expect, mailCount, mailFor, signUp, state, test } from "./helpers";

test.use({ trace: "off" });

async function signIn(page: Page, email: string, reauthenticate = false) {
  const ui = await uiMessages(page);
  const since = mailCount();
  if (!reauthenticate) {
    await page.goto("/login");
    await page.getByLabel(ui.login_email, { exact: true }).fill(email);
  }
  await page.getByRole("button", { name: reauthenticate ? ui.reauth_submit : ui.login_submit, exact: true }).click();
  await page.getByLabel(ui.login_code_label, { exact: true }).fill(await loginCodeFor(email, since, mailFor));
  await page.getByRole("button", { name: ui.login_code_submit, exact: true }).click();
}

async function captureJapaneseScreens(browser: Browser, page: Page, stage: "input" | "pending") {
  if (!process.env.E2E_EVIDENCE_DIR) return;
  const baseURL = state().baseURL;
  const context = await browser.newContext({ baseURL, ignoreHTTPSErrors: true, locale: "ja-JP",
    storageState: await page.context().storageState(), extraHTTPHeaders: clientHeaders("192.0.2.74") });
  try {
    await context.addCookies([{ name: "PARAGLIDE_LOCALE", value: "ja", url: baseURL }]);
    const evidence = await context.newPage();
    for (const width of [390, 1280]) {
      await evidence.setViewportSize({ width, height: 844 });
      if (stage === "input") {
        await evidence.goto("/settings#settings-login");
        const row = evidence.locator("#settings-login").getByRole("link", { name: ja.email_change_submit, exact: true });
        await row.scrollIntoViewIfNeeded();
        await captureScreenshot(evidence, { path: `ja-${width}-settings-login.png` }, "change-email");
      }
      await evidence.goto("/settings/email");
      await expect(evidence.locator("html")).toHaveAttribute("lang", "ja");
      await expect(evidence.getByLabel(stage === "input" ? ja.email_change_new : ja.login_code_label, { exact: true })).toBeVisible();
      await captureScreenshot(evidence, { path: `ja-${width}-${stage}.png` }, "change-email");
    }
  } finally {
    await context.close();
  }
}

test("changes an email address after reauthentication and signs out the other browser", async ({ browser, page }) => {
  const previous = "email_change_browser@example.com";
  const next = "email_change_destination@example.com";
  const clock = path.join(state().dir, "server-clock.txt");
  await page.setExtraHTTPHeaders(clientHeaders("192.0.2.74"));
  await signUp(page, previous, { handle: "quiet_change_member", mainLang: "en" });
  const other = await browser.newContext({ baseURL: state().baseURL, extraHTTPHeaders: clientHeaders("192.0.2.75"), ignoreHTTPSErrors: true });
  try {
    const otherPage = await other.newPage();
    await signIn(otherPage, previous);
    await expect(otherPage.locator("[data-member-menu-trigger]")).toHaveAttribute("title", "@quiet_change_member");

    fs.writeFileSync(clock, String(11 * 60_000));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/settings#settings-login");
    await page.getByRole("link", { name: en.email_change_submit, exact: true }).click();
    await expect(page).toHaveURL(url => url.searchParams.get("purpose") === "change-email");
    await signIn(page, previous, true);
    await expect(page).toHaveURL("/settings/email");
    await waitForHydration(page);
    await captureScreenshot(page, { path: "en-390-input.png" }, "change-email");
    await captureJapaneseScreens(browser, page, "input");
    const addressEntry = page.getByLabel(en.email_change_new, { exact: true });
    const send = page.getByRole("button", { name: en.email_change_send, exact: true });
    await addressEntry.fill(previous);
    await send.click();
    await expect(addressEntry).toHaveAttribute("aria-invalid", "true");
    await expect(addressEntry).toHaveAccessibleDescription(en.email_change_same);
    await addressEntry.fill(next);
    const since = mailCount();
    await send.click();
    const codeEntry = page.getByLabel(en.login_code_label, { exact: true });
    await expect(codeEntry).toBeVisible();
    await captureScreenshot(page, { path: "en-390-pending.png" }, "change-email");
    await captureJapaneseScreens(browser, page, "pending");
    await codeEntry.fill("invalid");
    await page.getByRole("button", { name: en.email_change_submit, exact: true }).click();
    await expect(codeEntry).toHaveAttribute("aria-invalid", "true");
    await expect(codeEntry).toHaveAccessibleDescription(en.login_code_invalid);
    await captureScreenshot(page, { path: "en-390-error.png" }, "change-email");

    const mail = await mailFor(next, since, en.email_change_code_subject);
    const code = mail.text.match(/\b\d{3} \d{3}\b/)?.[0].replace(" ", "");
    if (!code) throw new Error("The confirmation email did not contain a code");
    await waitForHydration(page);
    await codeEntry.fill(code);
    await page.getByRole("button", { name: en.email_change_submit, exact: true }).click();
    await expect(page.locator("#settings-login").getByRole("status")).toContainText(en.email_change_done);
    await expect(page.locator("#settings-login")).toContainText(next);
    await otherPage.goto("/settings");
    await expect(otherPage).toHaveURL(url => url.pathname === "/login");
    await otherPage.getByLabel(en.login_email, { exact: true }).fill(previous);
    await otherPage.getByRole("button", { name: en.login_submit, exact: true }).click();
    await expect(otherPage.getByText(en.login_not_registered, { exact: true })).toBeVisible();
    await signIn(otherPage, next);
    await expect(otherPage.locator("[data-member-menu-trigger]")).toHaveAttribute("title", "@quiet_change_member");
  } finally {
    fs.writeFileSync(clock, "0");
    await other.close();
  }
});
