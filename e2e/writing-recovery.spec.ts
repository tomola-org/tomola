import { expect, type Page } from "@playwright/test";
import { test } from "./editor-fixture";
import { baseOf, localDraftKey, olderLocalDraftKey, pendingDraftPrefix } from "../app/lib/local-draft";
import { LANG_LABELS } from "../app/lib/languages";
import { routeModule } from "./support/module-route";
import { beforeHydration } from "./support/prehydration";
import { captureScreenshot, clientHeaders, enMessages as m, formatMessage, state, openPostSettings, useMember as restoreWritingMember, waitForClientRoute, waitForFormReady } from "./helpers";
import { pressAcrossHydration } from "./support/early-actions";

const body = (page: Page) => page.locator('textarea[name="body"]').first();
const form = (page: Page) => page.locator("form", { has: body(page) }).first();
const saved = (page: Page) => expect(page.locator("[data-draft-autosave]")).toHaveAttribute("data-draft-autosave", "saved");
const navigate = (page: Page, path: string) => page.evaluate(path => {
  void (window as unknown as { __reactRouterDataRouter: { navigate(path: string): Promise<void> } }).__reactRouterDataRouter.navigate(path);
}, path);
async function open(page: Page, scenario: string, path = "/t/new") {
  await restoreWritingMember(page, `zwrite_${scenario}@example.com`, path);
  await waitForFormReady(form(page));
  await expect(form(page)).toHaveAttribute("data-autosave", "ready");
}
async function screenKey(page: Page) {
  const owner = await page.evaluate(() => sessionStorage.getItem("tomola:draft-owner"));
  if (!owner) throw new Error("Missing draft owner");
  return localDraftKey(owner, "topic-new:::");
}
async function putRecovery(page: Page, fields: [string, string][] = []) {
  const prefix = pendingDraftPrefix(await screenKey(page));
  await page.evaluate(({ fields, base, prefix }) => {
    const key = prefix + history.state.draftEditorId;
    if (!localStorage.getItem(key)) throw new Error("Missing device copy");
    localStorage.setItem(key, JSON.stringify({ title: "Recovered", body: "Recovered writing", base, savedAt: Date.now(), fields: JSON.stringify([["title", "Recovered"], ["body", "Recovered writing"], ...fields]), pending: true }));
  }, { fields, prefix, base: baseOf("", "") });
}
async function prepareRecovery(page: Page) {
  // A failed request gives the test an owned, unsent device record.
  await page.route("**/drafts/autosave**", route => route.abort());
  await body(page).fill("Device setup");
  await expect(page.locator("[data-draft-autosave]")).toHaveAttribute("data-draft-autosave", "failed");
  await page.evaluate(() => window.dispatchEvent(new Event("tomola:discard-unsaved")));
}
async function screenshots(page: Page, screen: string) {
  for (const width of [1280, 1100, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await captureScreenshot(page, { path: `${screen}-${width}.png`, fullPage: true, animations: "disabled" }, "writing-recovery");
  }
}

test("both offline posts can be opened after closing their tabs, without losing the displaced text", async ({ page, context }) => {
  await context.route("**/drafts/autosave**", route => route.abort());
  await open(page, "pair");
  const other = await context.newPage();
  await other.goto("/t/new");
  await expect(form(other)).toHaveAttribute("data-autosave", "ready");
  const posts = ["Offline article one", "Offline article two"];
  await body(page).fill(posts[0]);
  await body(other).fill(posts[1]);
  for (const tab of [page, other]) {
    await expect(tab.locator("[data-draft-autosave]")).toHaveAttribute("data-draft-autosave", "failed");
    await tab.close();
  }
  const reopened = await context.newPage();
  await reopened.goto("/t/new");
  await expect(form(reopened)).toHaveAttribute("data-autosave", "ready");
  const first = await body(reopened).inputValue();
  expect(posts).toContain(first);
  const offered = reopened.getByRole("button", { name: m.local_draft_open, exact: true });
  await offered.click();
  await expect(body(reopened)).toHaveValue(posts.find(text => text !== first)!);
  await offered.click();
  await expect(body(reopened)).toHaveValue(first);
});

test("discarding recovered writing restores language, question, introduction and destination controls", async ({ page, context }) => {
  await open(page, "discard");
  expect((await page.request.post("/v/ja", { form: { intent: "join" }, headers: { Origin: state().baseURL }, maxRedirects: 0 })).ok()).toBe(true);
  await prepareRecovery(page);
  await putRecovery(page, [["lang", "ja"], ["asksStance", "1"], ["intro", "1"], ["village", "ja"], ["villageExplicit", "1"]]);
  await page.close();
  const fresh = await context.newPage();
  await fresh.route("**/drafts/autosave**", route => route.abort());
  await fresh.goto("/t/new");
  await expect(body(fresh)).toHaveValue("Recovered writing");
  await expect(fresh.locator('input[name="village"]')).toHaveValue("ja");
  await fresh.getByRole("button", { name: m.local_draft_discard, exact: true }).click();
  await expect(body(fresh)).toHaveValue("");
  await expect(fresh.getByRole("checkbox", { name: m.asks_stance_checkbox, exact: true })).not.toBeChecked();
  await expect(fresh.locator('input[name="village"]')).toHaveValue("@zwrite_discard");
  await expect(fresh.locator('input[name="villageExplicit"]')).toHaveValue("0");
  await expect.poll(() => form(fresh).evaluate(form => Object.fromEntries(new FormData(form as HTMLFormElement)))).toMatchObject({ lang: "" });
  expect(await form(fresh).evaluate(form => new FormData(form as HTMLFormElement).has("asksStance"))).toBe(false);
  expect(await form(fresh).evaluate(form => new FormData(form as HTMLFormElement).get("intro"))).not.toBe("1");
  await screenshots(fresh, "discarded");
});

test("held activation cannot overwrite a recovered server link with early keystrokes", async ({ page, context }) => {
  await open(page, "held");
  await body(page).fill("Original saved writing"); await saved(page);
  const id = await page.locator('input[name="fromDraft"]').inputValue();
  await prepareRecovery(page);
  await page.close();
  const fresh = await context.newPage();
  await beforeHydration(fresh, "/t/new", async () => {
    await body(fresh).fill("Early replacement writing");
    const box = await body(fresh).boundingBox();
    await fresh.mouse.move(box!.x + 10, box!.y + 10);
    await fresh.mouse.down();
    // Track the held pointer before the keeper decides, then edit after it has
    // mounted but while the activation guard still owns the old record.
  }, async () => {
    await waitForFormReady(form(fresh));
    await body(fresh).fill("Early replacement writing continued");
    await fresh.waitForTimeout(1200);
    await fresh.mouse.up();
    await waitForClientRoute(fresh);
  });
  await saved(fresh);
  expect(await fresh.locator('input[name="fromDraft"]').inputValue()).not.toBe(id);
  expect(await (await fresh.request.get(`/drafts/${id}`)).text()).toContain("Original saved writing");
  await expect(fresh.getByRole("button", { name: m.local_draft_open, exact: true })).toBeVisible();
});

test("opening older writing preserves the last unsaved edits and controls for recovery", async ({ page }) => {
  await open(page, "older");
  await prepareRecovery(page);
  await page.evaluate(({ base, key }) => {
    localStorage.setItem(key, JSON.stringify({ title: "Older", body: "Older offered writing", base, savedAt: Date.now() }));
  }, { base: baseOf("", ""), key: olderLocalDraftKey(await screenKey(page)) });
  await page.reload();
  await expect(page.getByRole("button", { name: m.local_draft_open, exact: true })).toBeVisible();
  await body(page).fill("Final keystrokes before opening");
  await page.getByRole("button", { name: m.local_draft_open, exact: true }).click();
  await expect(body(page)).toHaveValue("Older offered writing");
  expect(await page.evaluate(() => {
    return Object.keys(localStorage).filter(key => key.includes(":topic-new:") && key.includes("~older:"))
      .map(key => JSON.parse(localStorage.getItem(key)!)).find(record => record.body === "Final keystrokes before opening");
  })).toMatchObject({ body: "Final keystrokes before opening", pending: true });
  await page.reload();
  await expect(body(page)).toHaveValue("Older offered writing");
  await page.getByRole("button", { name: m.local_draft_open, exact: true }).click();
  await expect(body(page)).toHaveValue("Final keystrokes before opening");
});

test("switching recovered posts keeps the destination and supplement with their own writing", async ({ page }) => {
  await open(page, "switch");
  expect((await page.request.post("/v/ja", { form: { intent: "join" }, headers: { Origin: state().baseURL }, maxRedirects: 0 })).ok()).toBe(true);
  await page.route("**/drafts/autosave**", route => route.abort());
  await page.evaluate(({ base, key }) => {
    const fields = JSON.stringify([["body", "Second article"], ["village", "ja"], ["villageExplicit", "1"]]);
    localStorage.setItem(key, JSON.stringify({ title: "", body: "Second article", fields, base, savedAt: Date.now() }));
  }, { base: baseOf("", ""), key: olderLocalDraftKey(await screenKey(page)) });
  await page.reload();
  await expect(form(page)).toHaveAttribute("data-autosave", "ready");
  await body(page).fill("First article");
  await page.locator("[data-village-target]").getByRole("button").click();
  await page.getByRole("menuitemradio", { name: formatMessage(m.village_personal_destination, { handle: "zwrite_switch" }), exact: true }).click();
  const destination = page.locator('input[name="village"]');
  await expect(page.locator('input[name="villageExplicit"]')).toHaveValue("1");
  await page.getByText(m.ai_material_add, { exact: true }).click();
  const extra = page.locator("#new-ai-material");
  await extra.fill("First article only");
  const switchPost = page.getByRole("button", { name: m.local_draft_open, exact: true });
  page.once("dialog", dialog => dialog.dismiss());
  await switchPost.click();
  await expect(body(page)).toHaveValue("First article");
  await expect(extra).toHaveValue("First article only");
  page.once("dialog", dialog => dialog.accept());
  await switchPost.click();
  await expect(body(page)).toHaveValue("Second article");
  await expect(destination).toHaveValue("ja");
  await expect(extra).toHaveValue("");
  await extra.fill("Second article only");
  const discard = page.locator("[data-draft-keeper] p").first().getByRole("button", { name: m.local_draft_discard, exact: true });
  page.once("dialog", dialog => dialog.dismiss());
  await discard.click();
  await expect(body(page)).toHaveValue("Second article");
  await expect(extra).toHaveValue("Second article only");
  await extra.fill("");
  await discard.click();
  await expect(body(page)).toHaveValue("First article");
  await expect(destination).toHaveValue("@zwrite_switch");
});

test("a fresh new-post navigation clears a hash-only editor while hash links keep writing", async ({ page }) => {
  await open(page, "hash");
  await body(page).fill("Writing on this history entry"); await saved(page);
  const id = await page.locator('input[name="fromDraft"]').inputValue();
  await navigate(page, "#note");
  await expect(page).toHaveURL(/#note$/);
  await expect(body(page)).toHaveValue("Writing on this history entry");
  await navigate(page, "/t/new");
  await expect(page).toHaveURL(/\/t\/new$/);
  await expect(body(page)).toHaveValue("");
  await expect(page.locator('input[name="fromDraft"]')).toHaveCount(0);
  expect(await (await page.request.get(`/drafts/${id}`)).text()).toContain("Writing on this history entry");
});

test("topic editing shows its fixed destination above the title without changing placement", async ({ page }) => {
  await open(page, "edit");
  await body(page).fill("Owned topic to edit"); await saved(page);
  await page.getByRole("button", { name: m.submit_post, exact: true }).click();
  await expect(page).toHaveURL(/\/t\/\d+\?posted=/);
  const path = new URL(page.url()).pathname;
  await page.goto(`${path}/edit`);
  await waitForFormReady(form(page));
  await screenshots(page, "topic-edit");
  const destination = page.locator("[data-village-target]");
  await expect(destination).toContainText(m.field_village);
  await expect(destination.getByRole("button")).toHaveCount(0);
  await expect(form(page).locator('input[name="village"]')).toHaveCount(0);
  expect(await destination.evaluate((element) => Boolean(element.compareDocumentPosition(document.querySelector('input[name="title"]')!) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
  await body(page).fill("Edited writing in the same place");
  await page.getByRole("button", { name: m.save_changes, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${path}\\?edited=`));
  expect(await (await page.request.get(`${path}.md`)).text()).toMatch(/^village: ["']?@zwrite_edit["']?$/m);
});

test("each rejected destination submission returns focus", async ({ page }) => {
  await page.setExtraHTTPHeaders(clientHeaders("10.31.4.7"));
  await open(page, "errors");
  await body(page).fill("---\nvillage: missing-destination\n---\nWriting needing a destination.");
  const submit = page.getByRole("button", { name: m.submit_post, exact: true });
  const destination = page.locator("[data-village-target]");
  for (let attempt = 0; attempt < 2; attempt++) {
    await submit.click();
    await expect(destination.getByRole("alert")).toHaveText(m.village_required);
    await expect(destination.getByRole("button")).toBeFocused();
  }
});

test("an unavailable initial destination leaves the writer's focus alone", async ({ page }) => {
  await open(page, "focus");
  await beforeHydration(page, "/t/new?village=missing-destination", async () => { await body(page).focus(); });
  await waitForFormReady(form(page));
  await expect(page.locator("[data-village-target]").getByRole("alert")).toHaveText(m.village_required);
  await expect(body(page)).toBeFocused();
});

test("the top destination accepts a press spanning hydration", async ({ page }) => {
  await open(page, "top_press");
  await pressAcrossHydration(page, "/t/new", () => page.locator("[data-village-target]").getByRole("button"));
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-village-target]").getByRole("button")).toBeFocused();
});

async function resumeWriting(page: Page, path: string) {
  await page.goto(path);
  await waitForFormReady(form(page));
  await expect(form(page)).toHaveAttribute("data-draft-recovery", "ready");
}

const openCopy = (page: Page) => page.getByRole("button", { name: m.local_draft_open, exact: true });
const copies = (page: Page) => page.evaluate(() => Object.entries(localStorage)
  .filter(([name]) => name.startsWith("tomola:draft:")).map(([, value]) => JSON.parse(value).body));

async function createArticle(page: Page) {
  await body(page).fill("Original article");
  await page.getByRole("button", { name: m.submit_post, exact: true }).click();
  await expect(page).toHaveURL(/\/t\/\d+\?posted=/);
  return new URL(page.url()).pathname;
}

for (const kind of ["topic", "reply", "same", "send"] as const) {
  test(`two tabs keep independent unsent writing for ${kind}`, async ({ page, context }) => {
    await open(page, `tab_${kind}`);
    const article = await createArticle(page);
    let path = `${article}/edit`;
    if (kind === "reply") {
      const posted = await page.request.post(article, { headers: { Origin: state().baseURL }, form: { body: "Original reply", lang: "en" }, maxRedirects: 0 });
      expect(posted.status()).toBe(302);
      path = `/c/${/#c-(\d+)/.exec(posted.headers().location)![1]}/edit`;
    } else if (kind === "same") path = article;
    await resumeWriting(page, path);
    const other = await context.newPage();
    await resumeWriting(other, path);
    const texts = ["A private revision", "Another unsent revision"];
    for (const i of kind === "reply" ? [1, 0] : [0, 1]) {
      await body([page, other][i]).fill(texts[i]);
      await expect.poll(() => copies(page)).toContain(texts[i]);
    }
    if (kind === "send") {
      await page.getByRole("button", { name: m.save_changes, exact: true }).click();
      await expect(page).not.toHaveURL(/\/edit$/);
      expect(await copies(page)).toContain(texts[1]);
    }
    await other.close();
    await page.close();
    const fresh = await context.newPage();
    await resumeWriting(fresh, path);
    const first = await body(fresh).inputValue();
    if (kind === "send") expect(first).toBe(texts[0]);
    else expect(texts).toContain(first);
    await openCopy(fresh).click();
    await expect(body(fresh)).toHaveValue(texts.find(text => text !== first)!);
    if (kind !== "send") {
      await openCopy(fresh).click();
      await expect(body(fresh)).toHaveValue(first);
    }
  });
}

async function createSavedDraft(page: Page, scenario: string) {
  await open(page, scenario);
  const ownerId = await page.locator('input[name="ownerId"]').first().inputValue();
  const headers = { Origin: state().baseURL };
  const response = await page.request.post("/drafts/autosave", { headers, form: { ownerId, newTopic: "1", title: "Initial title", body: "Initial body", lang: "en" } });
  expect(response.ok()).toBe(true);
  const { id, version } = await response.json() as { id: number; version: number };
  return { id, version, path: `/drafts/${id}`, ownerId };
}

async function offlineDraft(page: Page, path: string) {
  // Block keepalive requests too, even when the document is closing.
  await page.addInitScript(() => {
    const fetch = window.fetch.bind(window);
    window.fetch = (url, init) => String(url).includes("/drafts/autosave") && init?.method === "POST"
      ? Promise.reject(new TypeError("offline")) : fetch(url, init);
  });
  await resumeWriting(page, path);
  await expect(form(page)).toHaveAttribute("data-autosave", "ready");
}

for (const kind of ["body", "options", "stale"] as const) {
  test(`an offline draft recovers its destination, question and language (${kind})`, async ({ page, context }) => {
    const { path, id, version, ownerId } = await createSavedDraft(page, `draft_${kind}`);
    const headers = { Origin: state().baseURL };
    expect((await page.request.post("/v/ja", { form: { intent: "join" }, headers })).ok()).toBe(true);
    await offlineDraft(page, path);
    const defaultTarget = await page.locator('input[name="village"]').inputValue();
    const question = (tab: Page) => tab.getByRole("checkbox", { name: m.asks_stance_checkbox, exact: true });
    await question(page).check();
    await page.locator("[data-village-target]").getByRole("button").click();
    await page.getByRole("menuitemradio", { name: formatMessage(m.village_language_name, { language: new Intl.DisplayNames(["en"], { type: "language" }).of("ja")! }), exact: true }).click();
    await openPostSettings(page);
    await page.getByRole("combobox", { name: m.field_lang, exact: true }).click();
    await page.getByRole("option", { name: LANG_LABELS.ja, exact: true }).click();
    const text = kind === "body" ? "Revised while offline" : "Initial body";
    if (kind === "body") await body(page).fill(text);
    await expect(page.locator("[data-draft-autosave]")).toHaveAttribute("data-draft-autosave", "failed");
    if (kind === "stale") {
      const update = await page.request.post("/drafts/autosave", { headers, form: { ownerId, draftId: String(id), version: String(version), title: "Initial title", body: "Newer saved copy", lang: "fr" } });
      expect(update.ok()).toBe(true);
    }
    await page.close();
    const fresh = await context.newPage();
    await resumeWriting(fresh, path);
    if (kind === "stale") {
      await expect(body(fresh)).toHaveValue("Newer saved copy");
      await expect(question(fresh)).not.toBeChecked();
      await expect(fresh.locator('input[name="lang"]')).toHaveValue("fr");
      await openCopy(fresh).click();
    }
    await expect(body(fresh)).toHaveValue(text);
    await expect(question(fresh)).toBeChecked();
    await expect(fresh.locator('input[name="lang"]')).toHaveValue("ja");
    await expect(fresh.locator('input[name="village"]')).toHaveValue("ja");
    await saved(fresh);
    await fresh.close();
    const next = await context.newPage();
    await resumeWriting(next, path);
    await expect(question(next)).toBeChecked();
    await expect(next.locator('input[name="lang"]')).toHaveValue("ja");
    await expect(next.locator('input[name="village"]')).toHaveValue("ja");
    await expect(body(next)).toHaveValue(text);
    if (kind === "stale") {
      await openCopy(next).click();
      await expect(body(next)).toHaveValue("Newer saved copy");
      await expect(question(next)).not.toBeChecked();
      await expect(next.locator('input[name="lang"]')).toHaveValue("fr");
      await expect(next.locator('input[name="villageExplicit"]')).toHaveValue("0");
      await expect(next.locator('input[name="village"]')).toHaveValue(defaultTarget);
      await saved(next);
      await expect.poll(async () => (await (await next.request.get(`${path}.md`)).text()).includes("village: null")).toBe(true);
    }
  });
}

test("reopening a closed draft tab cannot adopt another editor's live writing", async ({ page, context }) => {
  const { path } = await createSavedDraft(page, "draft_pair");
  const other = await context.newPage();
  await offlineDraft(page, path);
  await offlineDraft(other, path);
  await body(other).fill("Second draft tab");
  await body(page).fill("First draft tab");
  await expect.poll(() => copies(page)).toEqual(expect.arrayContaining(["First draft tab", "Second draft tab"]));
  await other.close();
  const next = await context.newPage();
  await offlineDraft(next, path);
  await expect(body(next)).toHaveValue("Second draft tab");
  await expect(openCopy(next)).toHaveCount(0);
  await next.close();
  await page.close();
  const fresh = await context.newPage();
  await offlineDraft(fresh, path);
  const first = await body(fresh).inputValue();
  await openCopy(fresh).click();
  const second = await body(fresh).inputValue();
  expect([first, second].sort()).toEqual(["First draft tab", "Second draft tab"]);
});

test("prehydration text and an earlier edit both survive immediate departure", async ({ page, context }) => {
  await open(page, "tab_early");
  const path = `${await createArticle(page)}/edit`;
  await resumeWriting(page, path);
  await body(page).fill("Original correction");
  await expect.poll(() => copies(page)).toContain("Original correction");
  await beforeHydration(page, path, async () => { await body(page).fill("Typed before recovery"); });
  await expect(form(page)).toHaveAttribute("data-draft-recovery", "ready");
  await page.evaluate(() => dispatchEvent(new PageTransitionEvent("pagehide")));
  await page.close();
  const fresh = await context.newPage();
  await resumeWriting(fresh, path);
  await expect(body(fresh)).toHaveValue("Typed before recovery");
  await openCopy(fresh).click();
  await expect(body(fresh)).toHaveValue("Original correction");
});

test("a language-only correction before recovery loads survives departure and switching copies", async ({ page, context }) => {
  await open(page, "tab_early_lang");
  const path = `${await createArticle(page)}/edit`;
  await resumeWriting(page, path);
  await body(page).fill("Earlier correction");
  await expect.poll(() => copies(page)).toContain("Earlier correction");
  await page.close();
  const edit = await context.newPage();
  let release!: () => void;
  const pause = new Promise<void>(resolve => { release = resolve; });
  const intercept = await routeModule(edit, "app/components/editor-draft-keeper.tsx", async route => {
    await pause;
    await route.continue();
  });
  const language = (p: Page) => form(p).locator('input[name="lang"]');
  try {
    await edit.goto(path);
    await waitForFormReady(form(edit));
    await intercept.assertHit();
    await openPostSettings(edit);
    await edit.getByRole("combobox", { name: m.field_lang, exact: true }).click();
    await edit.getByRole("option", { name: LANG_LABELS.ja, exact: true }).click();
    await expect(language(edit)).toHaveValue("ja");
    release();
    await expect(form(edit)).toHaveAttribute("data-draft-recovery", "ready");
    await expect(body(edit)).toHaveValue("Original article");
    await expect(language(edit)).toHaveValue("ja");
    await edit.evaluate(() => dispatchEvent(new PageTransitionEvent("pagehide")));
  } finally {
    release();
    await intercept.dispose();
  }
  await edit.close();
  const fresh = await context.newPage();
  await resumeWriting(fresh, path);
  await expect(language(fresh)).toHaveValue("ja");
  await openCopy(fresh).click();
  await expect(body(fresh)).toHaveValue("Earlier correction");
  await expect(language(fresh)).toHaveValue("en");
  await openCopy(fresh).click();
  await expect(language(fresh)).toHaveValue("ja");
  await expect(body(fresh)).toHaveValue("Original article");
});

test("a settings-only edit before autosave loads reaches the server", async ({ page, context }) => {
  const { path } = await createSavedDraft(page, "draft_early");
  let release!: () => void;
  const pause = new Promise<void>(resolve => { release = resolve; });
  const intercept = await routeModule(page, "app/components/draft-autosave-content.tsx", async route => {
    await pause;
    await route.continue();
  });
  try {
    await resumeWriting(page, path);
    await intercept.assertHit();
    await page.getByRole("checkbox", { name: m.asks_stance_checkbox, exact: true }).check();
    release();
    await saved(page);
    const next = await context.newPage();
    await resumeWriting(next, path);
    await expect(next.getByRole("checkbox", { name: m.asks_stance_checkbox, exact: true })).toBeChecked();
  } finally {
    release();
    await intercept.dispose();
  }
});

test("without Web Locks, independent reply copies remain available on request", async ({ page, context }) => {
  await context.addInitScript(() => { Object.defineProperty(navigator, "locks", { value: undefined }); });
  await open(page, "tab_fallback");
  const path = await createArticle(page);
  const other = await context.newPage();
  await resumeWriting(page, path);
  await resumeWriting(other, path);
  await body(page).fill("First offline reply");
  await body(other).fill("Second offline reply");
  await expect.poll(() => copies(page)).toEqual(expect.arrayContaining(["First offline reply", "Second offline reply"]));
  await other.close();
  await page.close();
  const fresh = await context.newPage();
  await resumeWriting(fresh, path);
  await openCopy(fresh).click();
  const first = await body(fresh).inputValue();
  await openCopy(fresh).click();
  const second = await body(fresh).inputValue();
  expect([first, second].sort()).toEqual(["First offline reply", "Second offline reply"]);
});
