import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { captureScreenshot, clientHeaders, completeTrialFields, confirmMagicLink, enMessages as en, formatMessage, jaMessages as ja, requestMagicLink, state, waitForClientRoute } from "./helpers";

test("Japanese main language sets the display language after signup in an English browser and on another device", async ({ browser }, testInfo) => {
  const context = await browser.newContext({ locale: "en-US", extraHTTPHeaders: clientHeaders("192.0.2.246") });
  try {
    const { invitation } = JSON.parse(fs.readFileSync(path.join(state().dir, "display-language-signup.json"), "utf8"));
    const page = await context.newPage();
    await page.goto(invitation);
    await confirmMagicLink(page, await requestMagicLink(page, "locale_signup@example.com"));
    await expect(page).toHaveURL(/\/onboarding(?:\?|$)/);
    await waitForClientRoute(page);
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    const handle = page.getByRole("textbox", { name: en.onboarding_handle, exact: true });
    const chooseMainLanguage = async (name: string) => {
      await page.getByRole("combobox", { name: en.onboarding_home_area, exact: true }).click();
      await page.getByRole("listbox").getByRole("option", { name, exact: true }).click();
    };
    const native = page.getByRole("textbox", { name: formatMessage(en.display_name_language_label, { language: en.language_name_ja }), exact: true });
    const latin = page.getByRole("textbox", { name: en.display_name_romanized_label, exact: true });
    const otherScript = page.getByRole("textbox", { name: en.display_name_other_script_label, exact: true });
    const single = page.getByRole("textbox", { name: en.display_name_label, exact: true });
    const join = page.getByRole("button", { name: en.onboarding_join, exact: true });
    await handle.fill("locale_signup");
    await chooseMainLanguage("English");
    await expect(single).toBeVisible();
    await expect(otherScript).not.toBeVisible();
    await page.getByText(en.display_name_add_spelling, { exact: true }).click();
    await single.fill("Sky Writer");
    await otherScript.fill("青空の書き手");
    await page.reload();
    await waitForClientRoute(page);
    await expect(single).toHaveValue("Sky Writer");
    await expect(otherScript).toHaveValue("青空の書き手");
    await chooseMainLanguage("日本語");
    await expect(native).toHaveAccessibleDescription(en.onboarding_display_name_help);
    await expect(native).toHaveValue("青空の書き手");
    await expect(latin).toHaveValue("Sky Writer");
    await latin.fill("@Invalid");
    await chooseMainLanguage("English");
    await expect(single).toHaveValue("青空の書き手");
    await expect(otherScript).toHaveValue("@Invalid");
    expect(await single.evaluate(input => new FormData((input as HTMLInputElement).form!).get("displayNameLatin"))).toBe("@Invalid");
    await page.reload();
    await waitForClientRoute(page);
    await expect(single).toHaveValue("青空の書き手");
    await chooseMainLanguage("日本語");
    await expect(native).toHaveValue("青空の書き手");
    await expect(latin).toHaveValue("@Invalid");
    await completeTrialFields(page);
    await join.click();
    await expect(page.locator("#onboarding-error")).toHaveText(en.display_name_invalid);
    await expect(native).toHaveAttribute("aria-invalid", "true");
    await expect(latin).toHaveAttribute("aria-invalid", "true");
    await expect(latin).toHaveAccessibleDescription(`${en.onboarding_display_name_help} ${en.display_name_invalid}`);
    await expect(handle).not.toHaveAttribute("aria-invalid", "true");
    await expect(handle).not.toHaveAttribute("aria-describedby", /onboarding-error/);
    await expect(native).toHaveValue("青空の書き手");
    await expect(latin).toHaveValue("@Invalid");
    await page.goto("/languages");
    await page.goBack();
    await waitForClientRoute(page);
    await expect(native).toHaveValue("青空の書き手");
    await expect(latin).toHaveValue("@Invalid");
    await latin.fill("Sky Writer");
    await join.click();
    await expect(page.locator("html")).toHaveAttribute("lang", "ja");
    expect((await context.cookies()).find(cookie => cookie.name === "PARAGLIDE_LOCALE")?.value).toBe("ja");
    await page.goBack();
    await page.waitForLoadState("load");
    await expect(page.locator("[data-member-menu-trigger]")).toHaveAttribute("title", "@locale_signup");
    await expect.poll(async () => {
      try { return await page.evaluate(() => window.history.state?.onboarding ?? null); }
      catch (error) {
        if (error instanceof Error && error.message.includes("Execution context was destroyed")) return "navigating";
        throw error;
      }
    }).toBeNull();
    await page.goto("/u/locale_signup");
    await expect(page.getByRole("heading", { level: 1 })).toContainText("青空の書き手 @locale_signup");
    await page.goto("/settings");
    await expect(page.locator("#settings-languages").getByRole("combobox", { name: ja.language_select, exact: true }).locator('[data-slot="select-value"]')).toHaveText("日本語");
    await expect(page.locator("#settings-display-lang")).not.toBeVisible();
    await captureScreenshot(page, { path: testInfo.outputPath("languages-ja.png"), fullPage: true }, "display-language");
    await context.clearCookies({ name: "PARAGLIDE_LOCALE" });
    await page.goto("/settings?lang=fr");
    await expect(page.locator("html")).toHaveAttribute("lang", "ja");
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", "ja");
    const otherDevice = await browser.newContext({ locale: "en-US", extraHTTPHeaders: clientHeaders("192.0.2.247") });
    try {
      const otherPage = await otherDevice.newPage();
      await otherPage.goto("/login?next=/settings");
      await confirmMagicLink(otherPage, await requestMagicLink(otherPage, "locale_signup@example.com"));
      await expect(otherPage).toHaveURL(/\/settings$/);
      await expect(otherPage.locator("html")).toHaveAttribute("lang", "ja");
      expect((await otherDevice.cookies()).some(cookie => cookie.name === "PARAGLIDE_LOCALE")).toBe(false);
      await waitForClientRoute(page);
      await page.locator("#settings-languages").getByRole("combobox", { name: ja.language_select, exact: true }).click();
      await page.getByRole("listbox").getByRole("option", { name: "English", exact: true }).click();
      await expect(page.locator("html")).toHaveAttribute("lang", "en");
      await otherPage.reload();
      await expect(otherPage.locator("html")).toHaveAttribute("lang", "en");
      expect((await otherDevice.cookies()).some(cookie => cookie.name === "PARAGLIDE_LOCALE")).toBe(false);
    } finally { await otherDevice.close(); }
  } finally { await context.close(); }
});
