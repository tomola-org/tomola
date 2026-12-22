import path from "node:path";
import fs from "node:fs";
import { test, expect } from "@playwright/test";
import { useMember, clientHeaders, enMessages as en, jaMessages as ja, state } from "./helpers";

test("operators can compare evaluation runs and aggregate use signals on desktop and mobile", async ({ browser }) => {
  const evidence = process.env.E2E_EVIDENCE_DIR;
  for (const [locale, width, messages] of [["en-US", 1280, en], ["ja-JP", 390, ja]] as const) {
    const context = await browser.newContext({ locale, viewport: { width, height: 1000 }, extraHTTPHeaders: clientHeaders("10.54.21.1") });
    try {
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await context.addCookies([{ name: "PARAGLIDE_LOCALE", value: locale === "ja-JP" ? "ja" : "en", url: state().baseURL }]);
      await useMember(page, "mobile@example.com", "/admin/metrics");
      const section = page.getByTestId("quality-evaluations");
      await expect(section.getByRole("heading", { name: messages.quality_eval_title })).toBeVisible();
      await section.locator(":scope > details > summary").click();
      const runs = section.locator("details details");
      await expect(runs).toHaveCount(2);
      await expect(section.getByText(messages.quality_eval_same_provider, { exact: true }).first()).toBeVisible();
      await expect(section.getByText(messages.quality_eval_fake, { exact: true }).first()).toBeVisible();
      await expect(runs.first().getByRole("cell", { name: /-\d+\.\d \/ \+[1-9]\d*/ }).first()).toBeVisible();
      await expect(runs.first().getByText(messages.quality_eval_config_changed, { exact: true }).first()).toBeVisible();
      await page.getByTestId("quality-signals").locator("summary").click();
      await expect(page.getByTestId("quality-signals").getByRole("columnheader", { name: messages.quality_signals_scope, exact: true })).toBeVisible();
      const signal = page.getByTestId("quality-signals").getByRole("row").filter({ has: page.getByRole("cell", { name: "ja → en", exact: true }) });
      await expect(signal.getByRole("cell").nth(2).locator("span").last()).toHaveText(/^[1-9]\d* \/ \d+ \([\d.]+%\)$/);
      await expect(signal.getByRole("cell").nth(3).locator("span").last()).toHaveText(/^[1-9]\d* \/ [1-9]\d* \([\d.]+%\)$/);
      await page.getByTestId("quality-draft-edits").locator("summary").click();
      await expect(page.getByTestId("quality-draft-edits").getByRole("rowheader", { name: "MCP", exact: true })).toBeVisible();
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
      if (evidence) { fs.mkdirSync(evidence, { recursive: true }); await section.screenshot({ path: path.join(evidence, `eval-set-${locale}-${width}.png`) }); await page.getByTestId("quality-signals").screenshot({ path: path.join(evidence, `quality-signals-${locale}-${width}.png`) }); }
      await runs.last().locator("summary").click();
      await expect(runs.last()).toHaveAttribute("open", "");
      await expect(runs.last().getByText(messages.quality_eval_config_changed, { exact: true })).toHaveCount(0);
      expect(errors).toEqual([]);
    } finally { await context.close(); }
  }
});
