import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { enMessages as m, state, useMember } from "./helpers";

test.describe("native bulk marking", () => {
  test.use({ javaScriptEnabled: false });

  test("marks an unread followed thread on page two from a fully read first page", async ({ page }) => {
    await useMember(page, "notice_later_page@example.com", "/notifications?page=2");
    const unread = page.locator("main").getByText(m.notification_unread, { exact: true });
    const mark = page.getByRole("button", { name: m.notifications_mark_all, exact: true });
    await expect(unread).toHaveCount(1);
    await page.goto("/notifications");
    await expect(unread).toHaveCount(0);
    await mark.click();
    await expect(mark).toHaveCount(0);
    await page.goto("/notifications?page=2");
    await expect(unread).toHaveCount(0);
    await expect(mark).toHaveCount(0);
    await expect(page.getByText(m.notifications_all_read, { exact: true })).toBeVisible();
  });

  test("marks outside a read push selection and returns to the full list", async ({ page }) => {
    test.skip(process.env.WEB_PUSH !== "1", "Requires a push delivery");
    const delivery = fs.readFileSync(path.join(state().dir, "notice-subset"), "utf8");
    await useMember(page, "notice_subset@example.com", `/notifications?push=${delivery}`);
    await expect(page.locator("main").getByText(m.notification_unread, { exact: true })).toHaveCount(0);
    const mark = page.getByRole("button", { name: m.notifications_mark_all, exact: true });
    await mark.click();
    await expect(page).toHaveURL("/notifications");
    await expect(page.getByText(m.notifications_all_read, { exact: true })).toBeVisible();
    await expect(mark).toHaveCount(0);
  });
});

test("followed post activity and hidden notices alone have no bulk action", async ({ page }) => {
  await useMember(page, "notice_quiet@example.com", "/notifications");
  await expect(page.getByText(m.notifications_empty, { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: m.notifications_mark_all, exact: true })).toHaveCount(0);
});
