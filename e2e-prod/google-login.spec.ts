import fs from "node:fs";
import type { Page } from "@playwright/test";
import { test, expect, openUserMenu, signUp, state, useMember, watchCsp } from "./helpers";
import { enMessages, formatMessage, waitForClientRoute, waitForHydration } from "../e2e/helpers";
import { beforeHydration } from "../e2e/support/prehydration";
import { loginMethodReauthenticationPath } from "../app/lib/reauth";
import { GOOGLE_CONNECT_NAVIGATION_MEMBER, INVITATION_SETTINGS_MEMBER } from "./member-fixtures";

const enabled = process.env.E2E_GOOGLE_LOGIN === "1";

async function expectGoogleNavigation(page: Page, buttonName: string) {
  const blocked = page.waitForEvent("requestfailed", {
    predicate: request => request.isNavigationRequest() && new URL(request.url()).origin === "https://accounts.google.com",
    timeout: 15_000,
  });
  const [, attempted] = await Promise.all([page.getByRole("button", { name: buttonName, exact: true }).click(), blocked]);
  expect(attempted.failure()?.errorText).toContain("ERR_NAME_NOT_RESOLVED");
}

test("Google sign-in redirects after client navigation from a public page", async ({ page }) => {
  test.skip(!enabled);
  await page.goto("/why");
  await waitForHydration(page);
  const documentStart = await page.evaluate(() => performance.timeOrigin);
  await page.getByRole("banner").getByRole("link", { name: enMessages.login_title, exact: true }).click();
  await expect(page).toHaveURL("/login?next=%2Fwhy");
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentStart);
  await expectGoogleNavigation(page, enMessages.google_continue);
});

test("Connecting Google redirects after client navigation to settings", async ({ page }) => {
  test.skip(!enabled);
  await useMember(page, GOOGLE_CONNECT_NAVIGATION_MEMBER);
  await waitForHydration(page);
  const documentStart = await page.evaluate(() => performance.timeOrigin);
  const menu = await openUserMenu(page);
  await menu.getByRole("menuitem", { name: enMessages.nav_settings, exact: true }).click();
  await expect(page).toHaveURL(url => url.pathname === "/settings");
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentStart);
  await expectGoogleNavigation(page, enMessages.google_connect);
});

test("A settings form submits after client navigation from the invitation management document", async ({ page }) => {
  await signUp(page, INVITATION_SETTINGS_MEMBER, { handle: "invitation_settings", mainLang: "en" });
  const invitations = await page.goto("/invites/new");
  expect(invitations?.status()).toBe(200);
  await waitForHydration(page);
  const documentStart = await page.evaluate(() => performance.timeOrigin);
  const menu = await openUserMenu(page);
  await menu.getByRole("menuitem", { name: enMessages.nav_settings, exact: true }).click();
  await expect(page).toHaveURL(url => url.pathname === "/settings");
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentStart);

  if (!enabled) await page.getByText(enMessages.login_methods_compromise, { exact: true }).click();
  const button = page.getByRole("button", { name: enabled ? enMessages.google_connect : enMessages.login_methods_revoke, exact: true });
  const [response] = await Promise.all([
    page.waitForResponse(response => response.request().isNavigationRequest()
      && response.request().method() === "POST" && new URL(response.url()).pathname === "/settings"),
    button.click(),
  ]);
  const origin = await response.request().headerValue("origin");
  expect([302, 303], `settings POST returned ${response.status()} with Origin: ${origin}`).toContain(response.status());
  expect(origin).toBe(state().baseURL);
  const destination = new URL(response.headers().location, response.url());
  if (enabled) expect(destination.origin).toBe("https://accounts.google.com");
  else await expect(page).toHaveURL(url => url.pathname === "/login");
  expect(invitations?.headers()["referrer-policy"]).toBe("same-origin");
});

test("Google entrypoints and privacy text follow the feature flag without pre-button Google traffic", async ({ page }) => {
  const external: string[] = [];
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin === state().baseURL) return route.continue();
    external.push(url.hostname); return route.abort();
  });
  const csp = await watchCsp(page);
  const google = page.getByRole("button", { name: enMessages.google_continue, exact: true });
  await page.goto("/login");
  await expect(google).toHaveCount(enabled ? 1 : 0);

  const email = "google_invitee@example.com";
  await page.goto(new URL(state().invites[email]).pathname);
  const main = page.getByRole("main");
  const recipient = formatMessage(enMessages.invite_for, { email });
  const googleHelp = formatMessage(enMessages.invite_google_individual, { email });
  await expect(main.getByText(recipient, { exact: true })).toBeVisible();
  await expect(main.getByRole("button", { name: enMessages.invite_submit, exact: true })).toBeVisible();
  await expect(main.getByText(enMessages.invite_next, { exact: true })).toBeVisible();
  await expect(google).toHaveCount(enabled ? 1 : 0);
  await expect(main.getByText(enMessages.login_or, { exact: true })).toHaveCount(enabled ? 1 : 0);
  await expect(main.getByText(googleHelp, { exact: true })).toHaveCount(enabled ? 1 : 0);
  await expect(main.getByText(enMessages.invite_google_shared, { exact: true })).toHaveCount(0);
  const order = [recipient, enMessages.invite_submit, enMessages.invite_next];
  if (enabled) {
    await expect(google).toBeVisible();
    await expect(main.getByText(enMessages.login_or, { exact: true })).toBeVisible();
    await expect(main.getByText(googleHelp, { exact: true })).toBeVisible();
    order.push(enMessages.login_or, enMessages.google_continue, googleHelp);
  }
  expect((await main.locator("p, button").allTextContents()).filter(text => order.includes(text))).toEqual(order);

  await page.goto("/privacy?lang=en");
  await expect(page.getByRole("heading", { name: /Google sign-in/ })).toHaveCount(enabled ? 1 : 0);
  expect(external).toEqual([]);
  expect(csp.violations).toEqual([]); expect(csp.pageErrors).toEqual([]);
  expect(csp.hydrationWarnings).toEqual([]);
  await useMember(page, "google_controls@example.com"); await page.goto("/settings");
  await expect(page.locator("#settings-google")).toHaveCount(enabled ? 1 : 0);
  await expect(page.getByRole("button", { name: enMessages.google_connect, exact: true })).toHaveCount(enabled ? 1 : 0);
  if (!enabled) {
    expect((await page.request.post("/api/auth/sign-in/social", { data: { provider: "google" } })).status()).toBe(404);
    expect((await page.request.get("/api/auth/callback/google?state=fixture&code=fixture")).status()).toBe(404);
  }
});

test("Google navigation sends no invitation Referer and cancellation preserves email fallback", async ({ page }, testInfo) => {
  test.skip(!enabled);
  let authorization: URL | undefined;
  let referer: string | undefined;
  const contacts: string[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.origin !== state().baseURL) contacts.push(url.hostname);
  });
  const invitation = state().invites["google_cancel@example.com"];
  await page.goto(invitation);
  const google = page.getByRole("button", { name: enMessages.google_continue, exact: true });
  await expect(google).toBeVisible();
  expect(contacts).toEqual([]);
  const email = page.getByRole("button", { name: enMessages.invite_submit, exact: true });
  const blocked = page.waitForEvent("requestfailed", request => new URL(request.url()).hostname === "accounts.google.com");
  await google.click();
  const attempted = await blocked;
  expect(attempted.failure()?.errorText).toContain("ERR_NAME_NOT_RESOLVED");
  authorization = new URL(attempted.url());
  referer = (await attempted.allHeaders()).referer;
  expect(contacts).toEqual(["accounts.google.com"]);
  expect(referer).toBeUndefined();
  expect(authorization!.searchParams.get("scope")).toBe("openid email");
  expect(authorization!.searchParams.get("code_challenge_method")).toBe("S256");
  expect(authorization!.searchParams.has("nonce")).toBe(false);
  expect(authorization!.searchParams.has("login_hint")).toBe(false);
  expect(authorization!.searchParams.has("prompt")).toBe(false);
  expect(authorization!.searchParams.has("max_age")).toBe(false);
  await page.goto(`${state().baseURL}/api/auth/callback/google?error=access_denied&state=${authorization!.searchParams.get("state")}`);
  await expect(page).toHaveURL(/\/invite\?google=1&error=access_denied$/);
  const alert = page.getByRole("alert");
  const invitationHelp = formatMessage(enMessages.google_invitation_email, { email: "g***@example.com" });
  await expect(alert.getByText(enMessages.google_failed, { exact: true })).toHaveClass(/\btext-destructive\b/);
  await expect(alert.getByText(invitationHelp, { exact: true })).not.toHaveClass(/\btext-destructive\b/);
  await expect(alert.getByText(enMessages.google_email_fallback, { exact: true })).not.toHaveClass(/\btext-destructive\b/);
  await expect(email).toBeVisible();
  await expect(google).toBeVisible();
  const order = [enMessages.google_failed, invitationHelp, enMessages.google_email_fallback, enMessages.invite_submit, enMessages.google_continue];
  expect((await page.locator("main p, main button").allTextContents()).filter(text => order.includes(text))).toEqual(order);
  const log = fs.readFileSync(state().serverLog, "utf8");
  expect(log).not.toContain(new URL(invitation).pathname.split("/").at(-1)!);
  expect(log).not.toContain("google_cancel@example.com");
  await email.click();
  await expect(page.getByRole("heading", { name: enMessages.login_code_heading, exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("google-login.png"), fullPage: true });
});

for (const ua of ["Line/15.0", "FBAN/FBIOS;FBAV/1", "Messenger/1", "Instagram 300", "LinkedInApp LIAPP/1", "KAKAOTALK 26.1", "Mozilla/5.0 (Linux; Android 15; Pixel 9; wv) AppleWebKit/537.36 Version/4.0 Chrome/140.0 Mobile Safari/537.36"]) {
  test(`embedded browser ${ua} offers URL copying and email instead of Google`, async ({ browser }) => {
    test.skip(!enabled);
    const context = await browser.newContext({ userAgent: ua, baseURL: state().baseURL, javaScriptEnabled: false });
    const page = await context.newPage();
    try {
      for (const path of ["/login", state().invites["google_invitee@example.com"]]) {
        await page.goto(new URL(path, state().baseURL).toString());
        await expect(page.getByText(enMessages.google_open_browser, { exact: true })).toBeVisible();
        await expect(page.getByRole("button", { name: enMessages.google_copy_url, exact: true })).toBeVisible();
        await expect(page.getByRole("button", { name: enMessages.google_continue, exact: true })).toHaveCount(0);
      }
      await useMember(page, "google_controls@example.com"); await page.goto("/settings");
      await expect(page.locator("#settings-google [data-google-browser-note]")).toBeVisible();
      await expect(page.locator("#settings-google .google-login-form")).toHaveCount(0);
    } finally { await context.close(); }
  });
}

test("initial HTML offers Google on login, invitation and settings without JavaScript", async ({ browser }) => {
  const context = await browser.newContext({ baseURL: state().baseURL, javaScriptEnabled: false });
  const page = await context.newPage();
  try {
    for (const path of ["/login", state().invites["google_invitee@example.com"]]) {
      await page.goto(path);
      await expect(page.getByRole("button", { name: enMessages.google_continue, exact: true })).toHaveCount(enabled ? 1 : 0);
      await expect(page.getByRole("button", { name: enMessages.google_copy_url, exact: true })).toHaveCount(0);
    }
    await useMember(page, "google_controls@example.com"); await page.goto("/settings");
    await expect(page.getByRole("button", { name: enMessages.google_connect, exact: true })).toHaveCount(enabled ? 1 : 0);
    await expect(page.getByRole("button", { name: enMessages.google_copy_url, exact: true })).toHaveCount(0);
  } finally { await context.close(); }
});

for (const javaScriptEnabled of [false, true]) {
  test(`standalone CSS shows browser guidance with JavaScript ${javaScriptEnabled ? "enabled" : "disabled"}`, async ({ browser }) => {
    test.skip(!enabled);
    const context = await browser.newContext({ baseURL: state().baseURL, javaScriptEnabled, permissions: ["clipboard-read", "clipboard-write"] });
    const page = await context.newPage();
    try {
      for (const path of ["/login?next=%2F#ignored", `${state().invites["google_invitee@example.com"]}#ignored`, "/settings#settings-google"]) {
        if (path.startsWith("/settings") && javaScriptEnabled) {
          await useMember(page, "google_controls@example.com");
          await waitForClientRoute(page);
          const menu = await openUserMenu(page);
          const loaded = page.waitForResponse(response => new URL(response.url()).pathname === "/settings.data");
          await menu.getByRole("menuitem", { name: enMessages.nav_settings, exact: true }).click();
          expect((await loaded).ok()).toBe(true);
          await expect(page).toHaveURL(url => url.pathname === "/settings");
        } else {
          if (path.startsWith("/settings")) await useMember(page, "google_controls@example.com");
          await page.goto(path);
        }
        if (javaScriptEnabled) await waitForClientRoute(page);
        const google = page.locator(".google-login");
        await expect(google.locator(".google-login-form")).toBeVisible();
        await expect(google.locator("[data-google-browser-note]")).toBeHidden();
        // Playwright cannot emulate display-mode. Activate the shipped media
        // rule itself, without duplicating its declarations or using app JS.
        const applied = await page.evaluate(() => {
          let found = false;
          function activate(rules: CSSRuleList) {
            for (const rule of rules) {
              if (rule instanceof CSSMediaRule && /display-mode:\s*standalone/.test(rule.conditionText) && rule.cssText.includes(".google-login-form")) {
                rule.media.mediaText = "all"; found = true;
              } else if ("cssRules" in rule) activate((rule as CSSGroupingRule).cssRules);
            }
          }
          for (const sheet of document.styleSheets) activate(sheet.cssRules);
          return found;
        });
        expect(applied).toBe(true);
        await expect(google.locator(".google-login-form")).toBeHidden();
        await expect(google.locator("[data-google-browser-note]")).toBeVisible();
        // Role lookup excludes the display:none branch from accessibility.
        await expect(google.getByRole("button", { name: /Google/ })).toHaveCount(0);
        if (javaScriptEnabled) {
          await google.getByRole("button", { name: enMessages.google_copy_url, exact: true }).click();
          const expected = new URL(page.url()); expected.hash = "";
          expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(expected.href);
        }
      }
    } finally { await context.close(); }
  });
}

test("settings retain Google and adjacent control positions across hydration", async ({ page }, testInfo) => {
  test.skip(!enabled);
  await useMember(page, "google_controls@example.com");
  const csp = await watchCsp(page);
  const positions = () => page.evaluate(() => {
    // Other settings above this area replace their native fallback controls.
    // Measure from the preceding section to isolate movement caused by Google.
    const anchor = document.querySelector("#settings-passkeys")!.getBoundingClientRect().bottom;
    return ["#settings-google", "#settings-sessions", "#settings-advanced > summary"].map(selector => {
      const rect = document.querySelector(selector)!.getBoundingClientRect();
      return { selector, top: rect.top - anchor, height: rect.height };
    });
  });
  let before: Awaited<ReturnType<typeof positions>> = [];
  await beforeHydration(page, "/settings", async () => {
    await expect(page.locator(".google-login-form button")).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    before = await positions();
  });
  const after = await positions();
  await testInfo.attach("google-hydration-positions", { body: JSON.stringify({ before, after }, null, 2), contentType: "application/json" });
  for (let i = 0; i < before.length; i++) {
    expect(Math.abs(after[i].top - before[i].top), before[i].selector).toBeLessThanOrEqual(1);
    expect(Math.abs(after[i].height - before[i].height), before[i].selector).toBeLessThanOrEqual(1);
  }
  expect(csp.violations).toEqual([]); expect(csp.pageErrors).toEqual([]);
  expect(csp.hydrationWarnings).toEqual([]);
});

test("only explicit Google reauthentication requests fresh authentication", async ({ page }) => {
  test.skip(!enabled);
  const start = async () => {
    const blocked = page.waitForEvent("requestfailed", request => new URL(request.url()).hostname === "accounts.google.com");
    await page.getByRole("button", { name: enMessages.google_continue, exact: true }).click();
    const attempted = await blocked;
    expect(attempted.failure()?.errorText).toContain("ERR_NAME_NOT_RESOLVED");
    await page.waitForURL(url => url.protocol === "chrome-error:");
    return new URL(attempted.url()).searchParams;
  };
  await page.goto("/login");
  const ordinary = await start();
  expect(ordinary.has("max_age")).toBe(false);
  expect(ordinary.has("prompt")).toBe(false);

  await useMember(page, "google_reauthentication@example.com");
  const next = "/settings#settings-passkeys";
  const reauth = loginMethodReauthenticationPath(next, "remove-passkey", "remaining");
  await page.goto(reauth);
  await expect(page.getByText(enMessages.reauth_for_remove_passkey.replace("{who}", "@google_reauthentication"), { exact: true })).toBeVisible();
  const explicit = await start();
  expect(explicit.get("max_age")).toBe("0");
  expect(explicit.has("prompt")).toBe(false);
  await page.goto(`${state().baseURL}/api/auth/callback/google?error=google_reauth&error_description=provider-detail&state=${explicit.get("state")}`);
  await expect(page).toHaveURL(url => url.searchParams.get("error") === "google_reauth" && !url.searchParams.has("error_description"));
  await expect(page.getByRole("heading", { name: enMessages.reauth_title, exact: true })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveText(enMessages.google_failed);
  await expect(page.getByRole("alert")).toHaveClass(/\btext-destructive\b/);
  await expect(page.getByRole("button", { name: enMessages.google_continue, exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: enMessages.reauth_submit, exact: true })).toBeVisible();
});

test("settings show connection date and allow disconnecting while retaining email login", async ({ page }) => {
  test.skip(!enabled);
  await useMember(page, "google_disconnect@example.com"); await page.goto("/settings");
  const section = page.locator("#settings-google");
  await expect(section).toContainText(/Connected on \d{4}-\d{2}-\d{2}/);
  await section.getByRole("button", { name: enMessages.google_disconnect, exact: true }).click();
  await expect(section).toContainText(enMessages.google_not_connected);
  await expect(section.getByRole("button", { name: enMessages.google_connect, exact: true })).toBeVisible();
});

test("a missing invitation cookie asks the visitor to reopen the email link", async ({ page }) => {
  test.skip(!enabled);
  await page.goto(`${state().baseURL}/invite?google=1&error=access_denied`);
  await expect(page.getByText(enMessages.google_invitation_reopen, { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: enMessages.google_continue, exact: true })).toHaveCount(0);
});
