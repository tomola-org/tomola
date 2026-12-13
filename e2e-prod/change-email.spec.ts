import fs from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";
import { captureScreenshot, clientHeaders, enMessages as en, loginCodeFor, uiMessages } from "../e2e/helpers";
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
    await captureScreenshot(page, { path: "en-390-input.png" }, "change-email");
    await page.getByLabel(en.email_change_new, { exact: true }).fill(next);
    const since = mailCount();
    await page.getByRole("button", { name: en.email_change_send, exact: true }).click();
    const codeEntry = page.getByLabel(en.login_code_label, { exact: true });
    await expect(codeEntry).toBeVisible();
    await captureScreenshot(page, { path: "en-390-pending.png" }, "change-email");
    await codeEntry.fill("invalid");
    await page.getByRole("button", { name: en.email_change_submit, exact: true }).click();
    await expect(page.getByRole("alert")).toContainText(en.login_code_invalid);
    await captureScreenshot(page, { path: "en-390-error.png" }, "change-email");

    const mail = await mailFor(next, since, en.email_change_code_subject);
    const code = mail.text.match(/\b\d{3} \d{3}\b/)?.[0];
    if (!code) throw new Error("The confirmation email did not contain a code");
    await codeEntry.evaluate((element, value) => { (element as HTMLInputElement).value = value; }, code);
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
