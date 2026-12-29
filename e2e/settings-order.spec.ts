import { openTranslationSettings } from "./helpers";
import { LANG_LABELS } from "../app/lib/languages";
import { expect, type BrowserContext, type Page } from "@playwright/test";
import { deferred } from "../tests/helpers/deferred";
import { test } from "./editor-fixture";
import { captureScreenshot, useMember, waitForClientRoute, clientHeaders, enMessages as en, formatMessage } from "./helpers";

test.describe.configure({ mode: "serial" });
let nushiEnabled: boolean;
let context: BrowserContext;
let page: Page;

test.beforeAll(async ({ browser }, testInfo) => {
  nushiEnabled = process.env.E2E_VILLAGE_NUSHI !== "0" || (testInfo.config.metadata.publicReading && process.env.E2E_CHAT_NUSHI === "1");
  context = await browser.newContext({ locale: "en-US", extraHTTPHeaders: clientHeaders("10.26.63.1") });
  page = await context.newPage();
  await useMember(page, "settings_order@example.com");
});
test.afterAll(() => context?.close());

for (const width of [1280, 390]) {
  test(`everyday settings stay visible and advanced tools open through the contents at width ${width}`, async ({}, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/settings");
    await waitForClientRoute(page);
    await page.evaluate(() => window.scrollTo(0, 0));
    const contents = page.getByRole("navigation", { name: en.settings_title, exact: true });
    const advanced = page.locator("#settings-advanced");
    const languages = page.getByRole("region", { name: en.settings_langs_heading, exact: true });
    await expect(page.locator("#settings-display-lang")).not.toBeVisible();
    await openTranslationSettings(page);
    await expect(languages.getByRole("combobox", { name: en.display_lang_label, exact: true })).toBeVisible();
    await expect(languages.getByText(formatMessage(en.settings_display_effect, { lang: LANG_LABELS.en }), { exact: true })).toBeVisible();
    const profile = page.getByRole("region", { name: en.settings_profile_heading, exact: true });
    const handle = profile.getByRole("region", { name: en.settings_handle_heading, exact: true });
    await expect(handle.getByText("@settings_order", { exact: true })).toBeVisible();
    await expect(handle.getByLabel(en.onboarding_handle, { exact: true })).toBeHidden();
    await handle.locator("summary").click();
    await expect(handle.getByLabel(en.onboarding_handle, { exact: true })).toBeVisible();
    await handle.locator("summary").click();
    const records = page.getByRole("region", { name: en.settings_records_heading, exact: true });
    for (const name of [en.settings_media_title, en.settings_stances_link, en.settings_export_link]) await expect(records.getByRole("link", { name, exact: true })).toBeVisible();
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(advanced).not.toHaveAttribute("open");
    await expect(page.getByRole("heading", { name: en.settings_ai_heading, exact: true })).toBeVisible();
    await expect(contents.locator('a[href="#settings-advanced"]')).toHaveCount(1);
    await expect(contents.locator('a[href="#settings-links"], a[href="#settings-share"], a[href="#settings-export"]')).toHaveCount(0);
    await expect(contents).toBeInViewport({ ratio: 1 });
    const early = [en.settings_langs_heading, en.settings_email_heading, en.settings_profile_heading];
    const later = [en.settings_login_heading, en.settings_sessions_heading, en.settings_share_heading];
    for (const first of early) {
      for (const second of later) {
        const firstSection = page.getByRole("region", { name: first, exact: true });
        const secondId = await page.getByRole("region", { name: second, exact: true, includeHidden: true }).getAttribute("id");
        expect(await firstSection.evaluate((element, id) => Boolean(element.compareDocumentPosition(document.getElementById(id!)!) & Node.DOCUMENT_POSITION_FOLLOWING), secondId)).toBe(true);
      }
    }
    const expected = ["languages", "ai", ...(process.env.WEB_PUSH === "1" ? ["push"] : []), ...(nushiEnabled ? ["nushi"] : []), "email", "profile", "login", "records", "advanced"];
    expect(await contents.locator("a").evaluateAll(links => links.map(link => link.getAttribute("href")))).toEqual(expected.map(id => `#settings-${id}`));
    expect(await page.locator("main > section, main > details").evaluateAll(nodes => nodes.map(node => node.id))).toEqual(expected.map(id => `settings-${id}`));
    if (!nushiEnabled && process.env.VILLAGE_NUSHI_VOICE === "1" && (testInfo.config.metadata.publicReading || process.env.E2E_VILLAGES === "1")) {
      await expect(page.locator('main > a[href="/v/personal/settings_order#nushi-voice"]')).toHaveText(en.nushi_voice_title);
    }
    for (const link of await contents.getByRole("link").all()) {
      const href = await link.getAttribute("href");
      expect(href).toMatch(/^#.+/);
      const target = page.locator(href!);
      await expect(target).toHaveCount(1);
      const label = href === "#settings-advanced" ? target.locator(":scope > summary") : target.getByRole("heading").first();
      await expect(label).toHaveText((await link.innerText()).trim());
      await link.click();
      await expect(page).toHaveURL(new RegExp(`${href}$`));
      await expect(label).toBeInViewport();
    }
    expect(await page.locator("main section").evaluateAll(elements => elements.every(element => element.id.length > 0))).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.goto("/settings");
    await captureScreenshot(page, { path: testInfo.outputPath(`settings-${width}.png`), fullPage: true }, "e2e-settings-order");
    await page.locator("#settings-advanced > summary").click();
    await expect(advanced.getByRole("heading", { level: 2, name: en.settings_advanced_heading, exact: true })).toBeVisible();
    for (const name of [en.settings_automation_heading, en.settings_share_heading]) await expect(advanced.getByRole("heading", { level: 3, name, exact: true })).toBeVisible();
    const share = page.locator("#settings-share");
    await expect(share.getByRole("button", { name: en.settings_share_copy, exact: true })).toBeVisible();
    await expect(share.getByRole("textbox")).toBeHidden();
    await share.getByText(en.settings_share_show, { exact: true }).click();
    await expect(share.getByRole("textbox")).toBeVisible();
    await expect(page.getByRole("heading", { name: en.settings_ai_heading, exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await captureScreenshot(page, { path: testInfo.outputPath(`settings-advanced-${width}.png`), fullPage: true }, "e2e-settings-order");
  });
}

test("an invalid handle remains at its section with the error in view", async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/settings");
  await waitForClientRoute(page);
  const handle = page.getByRole("region", { name: en.settings_handle_heading, exact: true });
  await handle.locator("summary").click();
  await handle.getByLabel(en.onboarding_handle, { exact: true }).fill("invalid!handle");
  await handle.getByRole("button", { name: en.settings_handle_heading, exact: true }).click();
  await expect(page).toHaveURL(url => url.pathname === "/settings" && url.hash === "#settings-handle");
  await expect(handle.getByRole("alert")).toHaveText(en.onboarding_error_handle);
  await expect(handle.getByRole("alert")).toBeInViewport({ ratio: 1 });
  await expect(handle.getByLabel(en.onboarding_handle, { exact: true })).toHaveValue("invalid!handle");
});

test("credential revocation describes retained sign-in methods and links to passkey settings", async () => {
  await page.goto("/settings#settings-login-methods");
  await waitForClientRoute(page);
  const login = page.locator("#settings-login-methods");
  await login.getByText(en.login_methods_compromise, { exact: true }).click();
  await expect(login.getByText(en.login_methods_revoke_pending, { exact: true })).toBeVisible();
  await expect(login.getByText(en.login_methods_revoke_keep_passkeys, { exact: true })).toBeVisible();
  await expect(login.getByRole("link", { name: en.google_settings_heading, exact: true })).toHaveCount(0);
  await login.getByRole("link", { name: en.settings_passkeys_heading, exact: true }).click();
  await expect(page).toHaveURL(url => url.hash === "#settings-passkeys");
  await expect(page.locator("#settings-passkeys-heading")).toBeInViewport();
});

test("advanced section fragments open on arrival and after hash changes", async () => {
  for (const id of ["settings-tokens", "settings-share"]) {
    await page.goto(`/settings#${id}`);
    await waitForClientRoute(page);
    await expect(page.locator("#settings-advanced")).toHaveAttribute("open");
    await expect(page.locator(`#${id}`)).toBeInViewport();
    await expect(page.getByRole("navigation", { name: en.settings_title, exact: true }).getByRole("link", { name: en.settings_advanced_heading, exact: true })).toHaveAttribute("aria-current", "location");
  }
  // Change the hash without native fragment navigation to exercise the JavaScript fallback.
  await page.evaluate(() => {
    (document.getElementById("settings-advanced") as HTMLDetailsElement).open = false;
    history.replaceState(null, "", "#settings-share");
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
  await expect(page.locator("#settings-advanced")).toHaveAttribute("open");
  await expect(page.locator("#settings-share")).toBeInViewport();
});

test("AI-link revocation opens its own disclosure", async ({ browser }) => {
  const native = await browser.newContext({
    locale: "en-US", javaScriptEnabled: true,
    storageState: await context.storageState(), extraHTTPHeaders: clientHeaders("10.26.63.3"),
  });
  try {
    const nativePage = await native.newPage();
    await nativePage.goto("/settings");
    await expect(nativePage.locator("#settings-advanced")).not.toHaveAttribute("open");
    await nativePage.locator("#settings-links > summary").click();
    await nativePage.getByRole("button", { name: en.settings_ai_links_revoke, exact: true }).click();
    await expect(nativePage).toHaveURL(url => url.pathname === "/settings" && url.searchParams.get("saved") === "ai-links" && url.hash === "#settings-links");
    await expect(nativePage.locator("#settings-links")).toHaveAttribute("open");
    await expect(nativePage.locator("#settings-links").getByRole("status")).toBeInViewport();
    await nativePage.goto("/settings#settings-share");
    await waitForClientRoute(nativePage);
    await expect(nativePage.locator("#settings-advanced > summary")).toBeVisible();
  } finally {
    await native.close();
  }
});

for (const scrolled of [false, true]) {
  test(`settings fragment targets after push expansion ${scrolled ? "respect manual scrolling" : "stay aligned"}`, async ({ page: direct }) => {
    test.skip(process.env.WEB_PUSH !== "1", "Requires push settings");
    const release = deferred();
    await direct.route("**/push/state", async route => { await release.promise; await route.continue(); });
    await useMember(direct, "settings_order@example.com", "/settings#settings-email");
    const state = direct.locator("#settings-push [data-push-state]");
    const email = direct.locator("#settings-email");
    await expect(state).toHaveAttribute("data-push-state", "checking");
    // Simulate a browser without scroll anchoring while the initial check is pending.
    const initialY = await email.evaluate(target => {
      document.documentElement.style.overflowAnchor = "none";
      target.scrollIntoView();
      const y = window.scrollY;
      document.getElementById("settings-push")!.style.paddingBottom = "100vh";
      return y;
    });
    await waitForClientRoute(direct);
    await direct.evaluate(y => window.scrollTo(0, y), initialY);
    await expect(email).not.toBeInViewport();
    if (scrolled) {
      await direct.mouse.wheel(0, -100);
      await expect.poll(() => direct.evaluate(() => window.scrollY)).toBeLessThan(initialY);
    }
    release.resolve();
    await expect(state).toHaveAttribute("data-push-state", /^(?!checking$).+/);
    await waitForClientRoute(direct);
    if (scrolled) await expect(email).not.toBeInViewport();
    else await expect(direct.locator("#settings-email-heading")).toBeInViewport({ ratio: 1 });
  });
}

for (const javaScriptEnabled of [true, false]) {
  test(`settings fragment targets remain visible with JavaScript ${javaScriptEnabled ? "on" : "off"}`, async ({ browser }) => {
    const direct = await browser.newPage({ javaScriptEnabled, locale: "en-US", viewport: { width: 320, height: 568 } });
    try {
      const push = process.env.WEB_PUSH === "1";
      for (const id of [...(push ? ["push"] : []), ...(nushiEnabled ? ["nushi"] : []), "email"]) {
        await direct.goto("about:blank");
        await useMember(direct, "settings_order@example.com", `/settings#settings-${id}`);
        const section = direct.locator(`#settings-${id}`);
        const heading = direct.locator(`#settings-${id}-heading`);
        await expect(section).toHaveCount(1);
        await expect(heading).toHaveCount(1);
        if (javaScriptEnabled) {
          await waitForClientRoute(direct);
          if (push) await expect(direct.locator("#settings-push [data-push-state]")).toHaveAttribute("data-push-state", /^(?!checking$).+/);
        } else if (push) {
          await expect(direct.getByText(en.push_requires_javascript, { exact: true })).toBeVisible();
          await expect(direct.locator("#settings-push")).not.toContainText(en.push_checking);
        }
        await expect(heading).toBeInViewport({ ratio: 1 });
      }
    } finally { await direct.close(); }
  });
}
