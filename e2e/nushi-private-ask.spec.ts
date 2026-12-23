import { expect, type Locator, type Page, type Route } from "@playwright/test";
import { test } from "./editor-fixture";
import { chooseEditorMode, clientHeaders, enMessages as en, useMember, waitForClientRoute, waitForFormReady } from "./helpers";
import { expectNushiPending } from "./support/nushi-pending";

async function expectPendingAnswer(page: Page, submit: Locator) {
  const pattern = "**/ask/action*";
  let release!: () => void;
  let finished!: () => void;
  let intercepted = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const done = new Promise<void>(resolve => { finished = resolve; });
  const handler = async (route: Route) => {
    if (route.request().method() !== "POST") return route.continue();
    intercepted = true;
    try {
      await gate;
      await route.continue();
    } finally {
      finished();
    }
  };
  await page.route(pattern, handler);
  const status = page.locator("[data-nushi-status]");
  try {
    await submit.click();
    await expectNushiPending(page, status);
  } finally {
    release();
    if (intercepted) await done;
    await page.unroute(pattern, handler);
  }
  await expect(status).toHaveCount(0);
}

test("an owner publishes a knowledge shelf, asks privately and explicitly discusses a draft", async ({ page }) => {
  await page.context().setExtraHTTPHeaders(clientHeaders("192.0.2.216"));
  const path = "/v/personal/zask_shelf_owner";
  await useMember(page, "zask_shelf_owner@example.com", path);
  await waitForClientRoute(page);
  const setting = page.locator('form[action="/nushi/action"]');
  await expect(setting.getByRole("checkbox")).toBeChecked();
  await setting.getByRole("button", { name: en.save_changes, exact: true }).click();
  const shelf = page.locator("section").filter({ has: page.getByRole("heading", { name: en.village_material_title }) });
  await shelf.getByText(en.edit, { exact: true }).click();
  const body = "The orchard schedule is a proposal for public discussion.";
  await shelf.locator('textarea[name="aiMaterial"]').fill(body);
  await shelf.getByRole("button", { name: en.save_changes, exact: true }).click();
  await expect(page.locator("#material")).toContainText(body);
  await page.goto("/u/zask_shelf_owner#village");
  await page.getByRole("link", { name: en.post_ask_entry, exact: true }).click();
  await expect(page).toHaveURL(url => url.pathname === path + "/ask");
  await waitForClientRoute(page);
  await page.getByLabel(en.post_ask_question, { exact: true }).fill("What is the orchard schedule?");
  await expectPendingAnswer(page, page.getByRole("button", { name: en.post_ask_submit, exact: true }));
  await expect(page.locator("[data-ai-question-sources]")).toContainText(en.village_material_owner_label);
  await expect(page.locator("[data-ai-question-quotes]")).toHaveJSProperty("open", false);
  await page.getByRole("button", { name: en.nushi_clear_conversation, exact: true }).click();
  await expect(page.locator("[data-ai-question-answer]")).toHaveCount(0);
  await page.goto("/t/new");
  await waitForClientRoute(page);
  await waitForFormReady(page.locator('form[method="post"]').first());
  const editor = page.locator('textarea[name="body"]');
  let requests = 0;
  page.on("request", req => { if (req.method() === "POST" && new URL(req.url()).pathname.endsWith("/ask/action")) requests++; });
  const excerpt = "I think the orchard schedule needs a narrower scope.";
  const draft = "Private notes. " + excerpt + " More notes.";
  await editor.fill(draft);
  await page.getByText(en.nushi_workshop, { exact: true }).click();
  expect(requests).toBe(0);
  const send = page.getByRole("button", { name: en.nushi_workshop_send, exact: true });
  await editor.evaluate((el: HTMLTextAreaElement, text) => {
    el.focus();
    const start = el.value.indexOf(text);
    el.setSelectionRange(start, start + text.length);
    el.addEventListener("blur", () => el.setSelectionRange(0, 0), { once: true });
  }, excerpt);
  const sent = page.waitForRequest(req => req.method() === "POST" && new URL(req.url()).pathname.endsWith("/ask/action"));
  await expectPendingAnswer(page, send);
  expect((await sent).postDataJSON().question).toBe(excerpt);
  await expect(page.locator("[data-ai-question-answer]")).toBeVisible();
  await expect(page.locator("[data-ai-question-answer] ul.list-disc li").first()).toBeVisible();
  expect(requests).toBe(1);
  await expect(editor).toHaveValue(draft);
});

test("a private draft question sends only the passage selected in the rich text editor", async ({ page }) => {
  await page.context().setExtraHTTPHeaders(clientHeaders("192.0.2.223"));
  await useMember(page, "zask_shelf_owner@example.com", "/t/new");
  await waitForClientRoute(page);
  const body = page.locator('textarea[name="body"]');
  await waitForFormReady(page.locator("form", { has: body }));
  const excerpt = "the orchard schedule";
  await body.fill(`My private notes about **${excerpt}** are unfinished.`);
  await page.getByText(en.nushi_workshop, { exact: true }).click();
  const send = page.getByRole("button", { name: en.nushi_workshop_send, exact: true });
  const help = page.locator("details", { has: send }).getByRole("status");
  const defaultHelp = await help.innerText();
  await body.selectText();
  await expect(help).not.toHaveText(defaultHelp);
  await chooseEditorMode(page, en.editor_mode_rich);
  const editor = page.getByRole("textbox", { name: en.field_body, exact: true });
  await expect(body).toBeHidden();
  await expect(help).toHaveText(defaultHelp);

  // Releasing outside cancels the press, even if focus has already left the selection.
  await editor.focus();
  const passage = editor.getByText(excerpt, { exact: true });
  await passage.selectText();
  await expect(help).not.toHaveText(defaultHelp);
  await send.hover();
  await page.mouse.down();
  await page.evaluate(() => document.getSelection()?.removeAllRanges());
  await page.mouse.move(0, 0);
  await page.mouse.up();
  await expect(help).toHaveText(defaultHelp);

  await editor.focus();
  await passage.selectText();
  await editor.evaluate(el => {
    el.addEventListener("blur", () => document.getSelection()?.removeAllRanges(), { once: true });
  });
  const sent = page.waitForRequest(req => req.method() === "POST" && new URL(req.url()).pathname.endsWith("/ask/action"));
  await send.click();
  expect((await sent).postDataJSON()).toMatchObject({ workshop: true, question: excerpt, history: [] });
});
