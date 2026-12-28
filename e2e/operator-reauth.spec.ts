import fs from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { enMessages as m, formatMessage, loginWithMagicLink, openUserMenu, state, useMember, waitForClientRoute, waitForHydration } from "./helpers";
import { enablePasskeyAuthenticator } from "./passkey-helper";

async function installPasskey(page: Page, email: string) {
  const { client, authenticatorId } = await enablePasskeyAuthenticator(page);
  const credential = JSON.parse(fs.readFileSync(path.join(state().dir, "members", email + ".webauthn"), "utf8"));
  await client.send("WebAuthn.addCredential", { authenticatorId, credential });
}

async function verifyIdentity(page: Page) {
  await waitForHydration(page);
  await expect(page.getByRole("button", { name: m.reauth_submit, exact: true })).toHaveCount(0);
  await expect(page.locator('input[type="email"], input[autocomplete="one-time-code"]')).toHaveCount(0);
  await page.getByRole("button", { name: m.login_passkey, exact: true }).click();
}

test("an email login needs a passkey to open operator pages and resume pending actions", async ({ page }) => {
  const email = "reauth_operator@example.com";
  const destination = "/admin/roles?q=reauth_target";
  const clock = path.join(state().dir, "server-clock.txt");
  const previous = fs.readFileSync(clock, "utf8");
  const topic: { id: number } = JSON.parse(fs.readFileSync(path.join(state().dir, "reauth-topic.json"), "utf8"));
  const otherTab = await page.context().newPage();
  const sessionCookie = async () => (await page.context().cookies()).find(cookie => cookie.name.endsWith("better-auth.session_token"))?.value;
  const verify = async (markedReturn: string, cleanReturn: string) => {
    await expect(page).toHaveURL(url => url.pathname === "/login" && url.searchParams.get("reauth") === "operator" && url.searchParams.get("next") === markedReturn);
    await expect(page.getByText(formatMessage(m.reauth_for_operator, { who: "@reauth_operator" }), { exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: m.reauth_cancel, exact: true })).toHaveAttribute("href", cleanReturn === destination ? "/" : cleanReturn);
    await verifyIdentity(page);
    const notice = page.getByRole("status").filter({ hasText: m.reauth_action_pending });
    await expect(page).toHaveURL(markedReturn);
    await expect(notice).toBeVisible();
    await waitForClientRoute(page);
    await expect(page).toHaveURL(cleanReturn, { timeout: 12_000 });
    await expect(notice).toBeVisible();
  };
  try {
    await page.goto("/login");
    await loginWithMagicLink(page, email);
    await expect(page.locator('[data-member-menu-trigger][title="@reauth_operator"]')).toBeVisible();
    await openUserMenu(page);
    await page.getByRole("menuitem", { name: m.nav_admin, exact: true }).click();
    await expect(page).toHaveURL("/login?reauth=operator&next=%2Fmod");
    await installPasskey(page, email);
    await verifyIdentity(page);
    await expect(page).toHaveURL("/mod");
    await page.goto(destination);
    await waitForClientRoute(page);
    await otherTab.goto("/settings");
    await waitForClientRoute(otherTab);
    const displayName = otherTab.locator("#settings-display-name");
    await displayName.locator('input[name="displayName"]').fill("Verified Operator");
    const originalSession = await sessionCookie();
    expect(originalSession).toBeTruthy();
    const member = page.getByRole("listitem").filter({ hasText: "@reauth_target" });
    const suspend = member.getByRole("button", { name: m.mod_suspend, exact: true });
    const note = suspend.locator("xpath=ancestor::form").getByLabel(m.mod_note_short, { exact: true });
    await note.fill("Repeated unsolicited advertising.");
    fs.writeFileSync(clock, String(25 * 3_600_000));
    await suspend.click();
    await verify(`${destination}&reverified=1`, destination);
    expect(await sessionCookie()).not.toBe(originalSession);
    await displayName.getByRole("button", { name: m.save_changes, exact: true }).click();
    await expect(displayName.getByRole("status")).toHaveText(m.settings_saved);
    await expect(displayName.locator('input[name="displayName"]')).toHaveValue("Verified Operator");
    await expect(suspend).toBeVisible();
    await expect(note).toHaveValue("");

    const post = `/t/${topic.id}`;
    await page.goto(post);
    await waitForClientRoute(page);
    const panel = page.locator("summary").filter({ hasText: m.mod_panel_summary });
    await panel.click();
    await page.getByLabel(m.mod_note, { exact: true }).fill("Review the wording of this post.");
    const hide = page.getByRole("button", { name: m.mod_hide, exact: true });
    fs.writeFileSync(clock, String(50 * 3_600_000));
    await hide.click();
    const beforeVerification = await sessionCookie();
    await verify(`${post}?reverified=1#p-${topic.id}`, `${post}#p-${topic.id}`);
    expect(await sessionCookie()).not.toBe(beforeVerification);
    await panel.click();
    await expect(hide).toBeVisible();
    const hideNote = page.getByLabel(m.mod_note, { exact: true });
    await expect(hideNote).toHaveValue("");
    await hideNote.fill("Review the wording of this post.");
    await hide.click();
    await expect(page.getByRole("note").filter({ hasText: m.entry_hidden_mark })).toBeVisible();
    await expect(page).toHaveURL(`${post}#p-${topic.id}`);
    await expect(page.getByRole("status").filter({ hasText: m.reauth_action_pending })).toHaveCount(0);
  } finally {
    fs.writeFileSync(clock, previous);
    await otherTab.close();
  }
});

test("retrying shared invite creation clears the re-verification notice", async ({ page }) => {
  const email = "reauth_invite_retry@example.com";
  const destination = "/invites/shared";
  const clock = path.join(state().dir, "server-clock.txt");
  const previous = fs.readFileSync(clock, "utf8");
  const label = page.getByLabel(m.shared_invites_label, { exact: true });
  const create = page.getByRole("button", { name: m.shared_invites_create, exact: true });
  const notice = page.getByRole("status").filter({ hasText: m.reauth_action_pending });
  const copy = page.getByRole("button", { name: m.invites_copy, exact: true });
  try {
    await installPasskey(page, email);
    await useMember(page, email, destination);
    await waitForClientRoute(page);
    await label.fill("River cleanup");
    fs.writeFileSync(clock, String(25 * 3_600_000));
    await create.click();
    await expect(page).toHaveURL(url => url.pathname === "/login" && url.searchParams.get("reauth") === "operator" && url.searchParams.get("next") === `${destination}?reverified=1`);
    await verifyIdentity(page);
    await expect(page).toHaveURL(`${destination}?reverified=1`);
    await expect(notice).toBeVisible();
    await expect(copy).toHaveCount(0);
    await expect(label).toHaveValue("");
    await waitForClientRoute(page);
    await label.fill("River cleanup");
    await create.click();
    await expect(copy).toBeVisible();
    await expect(notice).toHaveCount(0);
  } finally {
    fs.writeFileSync(clock, previous);
  }
});

test("an operator sees the same invitation page after verification expires, and re-verifies only to open an operator tab", async ({ page }) => {
  const handle = "reauth_invite_operator";
  const email = `${handle}@example.com`;
  const destination = "/invites/shared";
  const clock = path.join(state().dir, "server-clock.txt");
  const previous = fs.readFileSync(clock, "utf8");
  try {
    await installPasskey(page, email);
    await useMember(page, email, "/invites/new");
    await waitForClientRoute(page);
    const tabs = page.getByRole("navigation", { name: m.invites_title, exact: true });
    const form = page.getByRole("main").locator("form");
    const names = [m.invites_tab_one, m.invites_tab_bulk, m.shared_invites_title];
    await expect(tabs.getByRole("link")).toHaveText(names);
    await expect(form).toHaveCount(1);
    const fields = await form.ariaSnapshot();
    fs.writeFileSync(clock, String(25 * 3_600_000));
    await page.reload();
    await waitForClientRoute(page);
    await expect(tabs.getByRole("link")).toHaveText(names);
    expect(await form.ariaSnapshot()).toBe(fields);
    await tabs.getByRole("link", { name: m.invites_tab_bulk, exact: true }).click();
    await expect(page).toHaveURL(url => url.pathname === "/login" && url.searchParams.get("reauth") === "operator" && url.searchParams.get("next") === "/invites/bulk");
    await page.getByRole("link", { name: m.reauth_cancel, exact: true }).click();
    await expect(page).toHaveURL("/invites/new");
    await waitForClientRoute(page);
    const document = await page.request.get(`${destination}?lang=en`, { maxRedirects: 0 });
    expect(document.status()).toBe(302);
    expect(document.headers().location).toBe("/login?reauth=operator&next=%2Finvites%2Fshared%3Flang%3Den");
    await page.getByRole("link", { name: m.shared_invites_title, exact: true }).click();
    await expect(page).toHaveURL(url => url.pathname === "/login" && url.searchParams.get("reauth") === "operator" && url.searchParams.get("next") === destination);
    await expect(page.getByText(formatMessage(m.reauth_for_operator, { who: `@${handle}` }), { exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: m.reauth_cancel, exact: true })).toHaveAttribute("href", "/invites/new");
    await verifyIdentity(page);
    await expect(page).toHaveURL(destination);
    await waitForClientRoute(page);
    await expect(page.getByRole("status").filter({ hasText: m.reauth_action_pending })).toHaveCount(0);
    await page.getByLabel(m.shared_invites_label, { exact: true }).fill("Orchard open day");
    await page.getByRole("button", { name: m.shared_invites_create, exact: true }).click();
    await expect(page.getByRole("button", { name: m.invites_copy, exact: true })).toBeVisible();
    await expect(page).toHaveURL(destination);
  } finally {
    fs.writeFileSync(clock, previous);
  }
});
