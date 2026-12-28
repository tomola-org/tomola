import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { captureScreenshot, enMessages as m, logSize, mailFor, state, useMember, waitForClientRoute } from "./helpers";

test("an operator sends a batch and shares a single manually created invitation", async ({ page }) => {
  await page.addInitScript(() => {
    const writes = { clipboard: "", shared: "" };
    Object.assign(window, { __invitationWrites: writes });
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { writes.clipboard = text; } } });
    Object.defineProperty(navigator, "share", { configurable: true, value: async ({ text }: { text: string }) => { writes.shared = text; } });
  });
  await useMember(page, "invite_bulk_operator@example.com", "/invites/bulk");
  await waitForClientRoute(page);
  const delivery = page.getByRole("group", { name: m.invites_bulk_delivery, exact: true });
  const sendEmail = delivery.getByRole("radio", { name: m.invites_bulk_send_email, exact: true });
  const linkOnly = delivery.getByRole("radio", { name: m.invites_bulk_link_only, exact: true });
  const mailLanguage = page.getByRole("combobox", { name: m.invites_bulk_mail_language, exact: true });
  await expect(delivery).toBeVisible();
  await expect(sendEmail).toHaveAccessibleDescription(m.invites_bulk_send_email_help);
  await expect(linkOnly).toHaveAccessibleDescription(m.invites_bulk_link_only_help);
  await expect(sendEmail).toBeChecked();
  await expect(mailLanguage).toBeVisible();
  const beforeDelivery = logSize();
  await page.getByLabel(m.invites_bulk_emails, { exact: true }).fill("bulk_browser_a@example.com\nbulk_browser_b@example.com");
  await page.getByRole("button", { name: m.invites_bulk_submit, exact: true }).click();
  const results = page.getByRole("region", { name: m.invites_bulk_results, exact: true });
  const invitationLink = /^https?:\/\/[^/?#\s]+\/invite\/[A-Za-z0-9_-]+\?openExternalBrowser=1$/m;
  for (const email of ["bulk_browser_a@example.com", "bulk_browser_b@example.com"]) {
    await expect(results.getByRole("listitem").filter({ hasText: email })).toContainText(m.invites_result_sent);
    await mailFor(email, beforeDelivery, { body: text => invitationLink.test(text) });
  }
  await expect(results.locator("code")).toHaveCount(0);
  await expect(page.getByLabel(m.invites_bulk_emails, { exact: true })).toHaveValue("");
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await captureScreenshot(page, { path: `operator-bulk-invites-${width}.png`, fullPage: true }, "operator-bulk-invites");
  }
  const waiting = page.getByRole("listitem").filter({ hasText: "bulk_waiting@example.com" })
    .filter({ hasText: m.invites_delivery_pending });
  const sendAgain = waiting.getByRole("button", { name: m.invites_reissue, exact: true });
  const address = page.getByLabel(m.invites_bulk_emails, { exact: true });
  await address.fill("still_writing@example.com");
  const beforeReissue = logSize();
  await sendAgain.click();
  const confirm = waiting.getByRole("checkbox");
  await expect(confirm).toBeFocused();
  await confirm.check();
  await sendAgain.click();
  await expect(waiting).toHaveCount(0);
  await expect(results).toContainText(m.invites_result_sent);
  await mailFor("bulk_waiting@example.com", beforeReissue, { body: text => invitationLink.test(text) });
  await expect(address).toHaveValue("still_writing@example.com");
  await linkOnly.check();
  await expect(mailLanguage).toBeHidden();
  const beforeLinkOnly = logSize();
  await page.getByLabel(m.invites_bulk_emails, { exact: true }).fill("bulk_browser_links_a@example.com\nbulk_browser_links_b@example.com");
  await page.getByRole("button", { name: m.invites_bulk_submit, exact: true }).click();
  await expect(results.locator("code")).toHaveCount(2);
  await expect(results.getByRole("button", { name: m.invites_copy_message, exact: true })).toHaveCount(0);
  await expect(results.getByRole("button", { name: m.invites_share, exact: true })).toHaveCount(0);
  await page.getByLabel(m.invites_bulk_emails, { exact: true }).fill("bulk_browser_single@example.com");
  await page.getByRole("button", { name: m.invites_bulk_submit, exact: true }).click();
  await expect(results.locator("code")).toHaveCount(1);
  const url = await results.locator("code").innerText();
  const message = await results.getByLabel(m.invites_message_label, { exact: true }).inputValue();
  expect(message).toContain(url);
  await results.getByRole("button", { name: m.invites_copy_message, exact: true }).click();
  await expect(results.getByRole("status")).toHaveText(m.invites_message_copied);
  await results.getByRole("button", { name: m.invites_share, exact: true }).click();
  expect(await page.evaluate(() => (window as unknown as { __invitationWrites: { clipboard: string; shared: string } }).__invitationWrites))
    .toEqual({ clipboard: message, shared: message });
  const mailLog = readFileSync(state().logFile).subarray(beforeLinkOnly).toString("utf8");
  expect(mailLog).not.toMatch(/\[mail\] to=bulk_browser_(?:links_[ab]|single)@example\.com\b/);
});
