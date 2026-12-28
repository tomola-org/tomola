import { readTopicTranslation } from "./helpers";
import fs from "node:fs";
import path from "node:path";
import { expect, type Locator, type Page, type Request, type Route } from "@playwright/test";
import { test } from "./editor-fixture";
import { captureScreenshot, useMember, formatMessage, messagePattern, clientHeaders, enMessages as en, state, waitForFormReady, escapeRegex } from "./helpers";
import { breakpointEm } from "./reading-style";


type Fixture = { topicId: number; englishId: number; placeholderId: number; replyId: number; invitation: string };
const fixture = (): Fixture => JSON.parse(fs.readFileSync(path.join(state().dir, "reading-page.json"), "utf8"));

async function selectPassage(page: Page, body: Locator, length: number) {
  // The quote button is drawn beside the selection, and only while the selection is on the screen: bring the start of the paragraph (a long one is taller than the screen) into view.
  await body.locator("p").first().evaluate(paragraph => { paragraph.scrollIntoView({ block: "start" }); window.scrollBy(0, -150); });
  await body.locator("p").first().evaluate((paragraph, size) => {
    const text = paragraph.firstChild!;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, Math.min(size, text.textContent!.length));
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  }, length);
  return page.evaluate(() => window.getSelection()!.toString().trim());
}

test("long originals and translations stay readable at desktop and phone widths", async ({ browser }) => {
  const f = fixture();
  const context = await browser.newContext({ extraHTTPHeaders: clientHeaders("10.57.0.1") });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await useMember(page, "reading_member@example.com");
    for (const width of [1366, 1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`/t/${f.topicId}?lang=en&orig=${f.topicId}`);
      const topic = page.locator(`#p-${f.topicId}`);
      const body = topic.locator("[data-reading-body]");
      const toc = topic.getByRole("navigation", { name: en.reading_toc });
      const sidebarVisible = await page.evaluate(em => matchMedia(`(min-width: ${em}em)`).matches, breakpointEm);
      const bylineAi = topic.locator("[data-reading-byline]").getByRole("button", { name: en.open_in_ai, exact: true });
      if (sidebarVisible) await expect(bylineAi).toBeHidden();
      else await expect(bylineAi).toBeVisible();
      await expect(page.locator("#reply [data-reply-heading]").getByRole("button", { name: en.open_in_ai, exact: true })).toBeVisible();
      for (const version of ["original", "translation"] as const) {
        await expect(body).toHaveAttribute("lang", version === "original" ? "ja" : "en");
        await expect(topic.locator("[data-article-signature]")).toContainText("@kim");
        // The language control is one name in the byline (what is read), after the title; it holds no row of its own above the title.
        const readingLanguage = topic.locator("[data-reading-byline] details.reading-lang-menu summary");
        await expect(readingLanguage).toBeVisible();
        expect(await readingLanguage.evaluate(summary => {
          const heading = summary.closest("article")?.querySelector("h1");
          return !!heading && !!(heading.compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_FOLLOWING);
        })).toBe(true);
        await expect(topic.locator("[data-reading-tools] a[hreflang]")).toHaveCount(0);
        if (version === "translation") await expect(topic.locator("[data-reading-language]").getByRole("link", { name: en.show_original, exact: true })).toBeVisible();
        await expect(topic.locator("[data-reading-time]")).toBeVisible();
        await expect(toc).toHaveCount(1);
        if (await toc.locator("summary").isVisible() && !(await toc.locator("details").evaluate(details => (details as HTMLDetailsElement).open))) await toc.locator("summary").click();
        // The side column shows the title above the contents; the folded list begins with it.
        const start = (sidebarVisible ? topic.locator(".reading-toc-sidebar") : toc).getByRole("link").first();
        await expect(start).toHaveText(await topic.getByRole("heading", { level: 1 }).innerText());
        const sections = toc.locator('a[href^="#"]');
        const first = sections.first();
        await expect(first).toBeVisible();
        const expectedHeading = await body.locator("h2").first().innerText();
        await expect(first).toHaveText(expectedHeading);
        const href = await first.getAttribute("href");
        await first.click();
        expect(new URL(page.url()).hash).toBe(href);
        await expect(body.locator(href!)).toBeInViewport();
        // The title leads back to the start and to the address without a section, keeping the version being read.
        const { pathname, search } = new URL(page.url());
        await start.click();
        await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
        await expect(page).toHaveURL(url => url.href === `${url.origin}${pathname}${search}`);
        await expect(body).toHaveAttribute("lang", version === "original" ? "ja" : "en");
        expect(await sections.count()).toBe(6);
        await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
        if (process.env.E2E_EVIDENCE_DIR) {
          fs.mkdirSync(process.env.E2E_EVIDENCE_DIR, { recursive: true });
          await page.evaluate(() => window.scrollTo(0, 0));
          await captureScreenshot(page, { path: path.join(process.env.E2E_EVIDENCE_DIR, `${width}-${version}.png`), fullPage: false }, "e2e-reading-page");
          await body.locator("pre").scrollIntoViewIfNeeded();
          await captureScreenshot(page, { path: path.join(process.env.E2E_EVIDENCE_DIR, `${width}-${version}-blocks.png`), fullPage: false }, "e2e-reading-page");
        }
        if (version === "original") await readTopicTranslation(topic);
      }
      await topic.getByRole("link", { name: en.reading_show_older, exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`old=${f.topicId}(?:&|#|$)`));
      await expect(toc).toHaveCount(0);
      await expect(topic.locator("[data-reading-time]")).toHaveCount(0);
      await expect(body).toContainText("A short earlier translation.");
      await expect(topic.locator("[data-reading-language]")).toContainText(en.label_from_lang_human.replace("{lang}", en.language_name_ja));
      await expect(topic.getByRole("link", { name: en.show_original, exact: true })).toBeVisible();
      await page.goto(`/t/${f.englishId}`);
      await expect(page.locator("[data-reading-body]")).toHaveAttribute("lang", "en");
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
      if (process.env.E2E_EVIDENCE_DIR) await captureScreenshot(page, { path: path.join(process.env.E2E_EVIDENCE_DIR, `${width}-english-original.png`) }, "e2e-reading-page");
    }

    const form = page.locator("#reply form");
    const textarea = form.locator('textarea[name="body"]');
    const body = page.locator(`#p-${f.topicId} [data-reading-body]`);
    // A quotation says where it comes from: a last line linking to the post (or reply) it was taken from.
    const source = (id: number, kind: "p" | "c") => `\\n>\\n> — \\[[^\\]\\n]+\\]\\(/t/${f.topicId}#${kind}-${id}\\)`;
    const build = process.env.E2E_SERVER === "build";
    let release!: () => void;
    const pause = new Promise<void>(resolve => { release = resolve; });
    const asset = /\/assets\/entry-form-controls-[^/]+\.js$/;
    const quotePath = `/t/${f.topicId}?lang=en&tr=${f.topicId}&reply_to=`;
    // The preceding page can still start its idle import as we leave it.
    const isQuoteControls = (request: Request) =>
      asset.test(request.url()) && request.headers().referer === new URL(quotePath, request.url()).href;
    const holdControls = async (route: Route) => {
      if (isQuoteControls(route.request())) await pause;
      await route.continue();
    };
    if (build) await page.route(asset, holdControls);
    let passage: string;
    let replyPassage: string;
    try {
      const requested = build ? page.waitForRequest(isQuoteControls) : undefined;
      await page.goto(quotePath, { waitUntil: build ? "commit" : "load" });
      if (!build) await waitForFormReady(form);
      await textarea.fill("A draft to keep.");
      passage = await selectPassage(page, body, 75);
      await page.getByRole("button", { name: en.quote_reply, exact: true }).click();
      await expect(textarea).toHaveValue(new RegExp(`^A draft to keep\\.\\n\\n> ${escapeRegex(passage)}${source(f.topicId, "p")}\\n\\n$`));
      await expect(textarea).toBeFocused();
      await expect(form.locator('input[name="parentId"]')).toHaveValue("");
      expect(await textarea.inputValue()).toContain(formatMessage(en.quote_source_machine, { language: en.language_name_en }));
      replyPassage = await selectPassage(page, page.locator(`#c-${f.replyId} [data-quote-entry]`), 100);
      if (requested) {
        await requested;
        await expect(form).not.toHaveAttribute("data-ready", "true");
      }
      await page.getByRole("button", { name: en.quote_reply, exact: true }).click();
      if (build) await expect(textarea).toBeFocused();
    } finally {
      release();
    }
    await waitForFormReady(form);
    if (build) await page.unroute(asset, holdControls);
    await expect(textarea).toHaveValue(new RegExp(`^A draft to keep\\.\\n\\n> ${escapeRegex(passage)}${source(f.topicId, "p")}\\n\\n\\n\\n> ${escapeRegex(replyPassage)}${source(f.replyId, "c")}\\n\\n$`));
    await expect(form.locator('input[name="parentId"]')).toHaveValue(String(f.replyId));
    await expect(form.getByText(formatMessage(en.reply_target_note, { handle: "kim" }), { exact: true })).toBeVisible();
    await expect(form.getByRole("link", { name: en.reply_target_link, exact: true })).toHaveAttribute("href", new RegExp(`#c-${f.replyId}$`));
    const targetHref = await form.getByRole("link", { name: en.reply_target_link, exact: true }).getAttribute("href");
    expect(new URL(targetHref!, page.url()).search).toBe(new URL(page.url()).search);
    expect(await textarea.inputValue()).toContain(formatMessage(en.quote_source_original, { language: en.language_name_en }));
    // Moving within the page reads nothing again and keeps the draft and its target.
    const narrow = page.viewportSize()!;
    await page.setViewportSize({ width: 1366, height: 900 });
    const rail = page.locator(".reading-toc-sidebar");
    const start = rail.getByRole("link").first();
    const section = rail.getByRole("navigation", { name: en.reading_toc }).getByRole("link").first();
    const draftBeforeMove = await textarea.inputValue();
    const isRead = (request: Request) => request.method() === "GET" && new URL(request.url()).pathname === `/t/${f.topicId}.data`;
    const reads: string[] = [];
    const recordReads = (request: Request) => { if (isRead(request)) reads.push(request.url()); };
    page.on("request", recordReads);
    await form.getByRole("link", { name: en.reply_target_link, exact: true }).click();
    await expect.poll(() => new URL(page.url()).hash).toBe(`#c-${f.replyId}`);
    await section.click();
    await expect.poll(() => new URL(page.url()).hash).toBe(await section.getAttribute("href"));
    await start.click();
    await expect.poll(() => new URL(page.url()).hash).toBe("");
    await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
    await rail.getByRole("link", { name: en.reply_write_title, exact: true }).click();
    await expect.poll(() => new URL(page.url()).hash).toBe("#reply");
    await expect(textarea).toHaveValue(draftBeforeMove);
    await expect(form.locator('input[name="parentId"]')).toHaveValue(String(f.replyId));
    expect(reads).toEqual([]);
    page.off("request", recordReads);
    await page.setViewportSize(narrow);
    // Quoting the topic again preserves the selected reply target.
    await selectPassage(page, body, 40);
    await page.getByRole("button", { name: en.quote_reply, exact: true }).click();
    await expect(form.locator('input[name="parentId"]')).toHaveValue(String(f.replyId));
    const draftBeforeClear = await textarea.inputValue();
    await form.getByRole("link", { name: en.reply_target_clear, exact: true }).click();
    await expect(form.getByText(formatMessage(en.reply_target_note, { handle: "kim" }), { exact: true })).toHaveCount(0);
    await expect(textarea).toHaveValue(draftBeforeClear);
    await selectPassage(page, page.locator(`#c-${f.replyId} [data-quote-entry]`), 100);
    await page.getByRole("button", { name: en.quote_reply, exact: true }).click();
    await expect(form.locator('input[name="parentId"]')).toHaveValue(String(f.replyId));

    await selectPassage(page, body, 1100);
    await expect(page.getByRole("button", { name: en.quote_reply, exact: true })).toBeHidden();
    await page.evaluate(({ topicId, replyId }) => {
      const range = document.createRange();
      range.setStart(document.querySelector(`#p-${topicId} [data-reading-body] p`)!.firstChild!, 0);
      range.setEnd(document.querySelector(`#c-${replyId} [data-quote-entry] p`)!.firstChild!, 5);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
    }, f);
    await expect(page.getByRole("button", { name: en.quote_reply, exact: true })).toBeHidden();
    await page.getByRole("heading", { level: 1 }).evaluate(heading => {
      const range = document.createRange();
      range.selectNodeContents(heading);
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
    });
    await expect(page.getByRole("button", { name: en.quote_reply, exact: true })).toBeHidden();
    // A refused POST must keep the quote's target as well as the draft for retrying.
    const draftBeforeError = await textarea.inputValue();
    const invalidDraft = `---\ntype: topic\n---\n\n${draftBeforeError}`;
    await textarea.fill(invalidDraft);
    const refusal = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname.startsWith(`/t/${f.topicId}`));
    await page.getByRole("button", { name: en.submit_reply, exact: true }).click();
    expect((await refusal).status()).toBe(400);
    await expect(form.getByText(en.error_frontmatter_type, { exact: true })).toBeVisible();
    await expect(textarea).toHaveValue(invalidDraft);
    await expect(form.locator('input[name="parentId"]')).toHaveValue(String(f.replyId));
    await expect(form.getByText(formatMessage(en.reply_target_note, { handle: "kim" }), { exact: true })).toBeVisible();
    await form.getByRole("link", { name: en.reply_target_clear, exact: true }).click();
    await expect(form.getByText(formatMessage(en.reply_target_note, { handle: "kim" }), { exact: true })).toHaveCount(0);
    await expect(textarea).toHaveValue(invalidDraft);
    await textarea.fill(draftBeforeError);
    await selectPassage(page, page.locator(`#c-${f.replyId} [data-quote-entry]`), 100);
    await page.getByRole("button", { name: en.quote_reply, exact: true }).click();
    await expect(form.locator('input[name="parentId"]')).toHaveValue(String(f.replyId));
    // The title must not cut off a reply being sent.
    await page.setViewportSize({ width: 1366, height: 900 });
    const topicData = (url: URL) => url.pathname === `/t/${f.topicId}.data`;
    const hold = async (method: string) => {
      let answer!: () => void;
      const held = new Promise<void>(resolve => { answer = resolve; });
      const handler = async (route: Route) => {
        if (route.request().method() === method) await held;
        await route.continue().catch(() => {});
      };
      await page.route(topicData, handler);
      return { request: page.waitForRequest(request => request.method() === method && topicData(new URL(request.url()))),
        release: answer, stop: () => page.unroute(topicData, handler) };
    };
    const sending = await hold("POST");
    await page.getByRole("button", { name: en.submit_reply, exact: true }).click();
    await sending.request;
    await start.click();
    await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
    sending.release();
    await expect(page).toHaveURL(url => url.pathname === `/t/${f.topicId}` && /^\d+$/.test(url.searchParams.get("posted") ?? "") && url.hash === `#c-${url.searchParams.get("posted")}`);
    const postedId = new URL(page.url()).hash;
    const posted = page.locator(postedId);
    await expect(page.locator(`[data-reply-branch="${f.replyId}"] #${new URL(page.url()).hash.slice(1)}`)).toBeVisible();
    await expect(posted.getByRole("link", { name: messagePattern(en.reply_parent_link, { handle: /[a-z0-9_]+/ }), exact: true })).toHaveCount(0);
    await expect(posted.locator("blockquote").first()).toContainText(passage);
    await expect(form.locator('textarea[name="body"]')).toBeEmpty();
    await sending.stop();
    // Nor discard the read that follows a save: its result would never appear. The reply target stays here too.
    await selectPassage(page, page.locator(`#c-${f.replyId} [data-quote-entry]`), 100);
    await page.getByRole("button", { name: en.quote_reply, exact: true }).click();
    await expect(form.locator('input[name="parentId"]')).toHaveValue(String(f.replyId));
    const reading = await hold("GET");
    await rail.getByRole("button", { name: en.saved_add, exact: true }).click();
    await reading.request;
    await start.click();
    await expect.poll(() => new URL(page.url()).hash).toBe("");
    reading.release();
    await expect(rail.getByRole("button", { name: en.saved_remove, exact: true })).toBeVisible();
    await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
    await expect(form.locator('input[name="parentId"]')).toHaveValue(String(f.replyId));
    await reading.stop();
    await page.goto(`/t/${f.placeholderId}`);
    await expect(page.getByText(en.entry_hidden_placeholder, { exact: true })).toBeVisible();
    await expect(page.locator("[data-reading-body]")).toHaveCount(0);
    await page.getByRole("button", { name: en.open_in_ai, exact: true }).click();
    await expect(page.getByRole("dialog", { name: en.open_in_ai_dialog_title })).toBeVisible();
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});

test("public and no-JavaScript readers retain contents links and never get quote controls", async ({ browser }) => {

  const f = fixture();
  for (const javaScriptEnabled of [true, false]) {
    const context = await browser.newContext({ javaScriptEnabled, viewport: { width: 390, height: 844 }, extraHTTPHeaders: clientHeaders(javaScriptEnabled ? "10.57.0.3" : "10.57.0.4") });
    const page = await context.newPage();
    try {
      await page.goto(`/t/${f.topicId}?orig=${f.topicId}&lang=en`);
      const toc = page.getByRole("navigation", { name: en.reading_toc });
      await toc.locator("summary").click();
      const address = page.url();
      const href = await toc.getByRole("link").nth(1).getAttribute("href");
      await toc.getByRole("link").nth(1).click();
      expect(new URL(page.url()).hash).toBe(href);
      await expect(page.locator(href!)).toBeInViewport();
      // Without scripts, the browser reads the page again and the list is folded.
      await toc.getByRole("link").first().click();
      await expect(page).toHaveURL(address);
      await expect.poll(() => page.getByRole("heading", { level: 1 }).evaluate(heading => heading.getBoundingClientRect().top)).toBeGreaterThan(0);
      await readTopicTranslation(page.locator(`#p-${f.topicId}`));
      await expect(page.locator("[data-reading-body]")).toHaveAttribute("lang", "en");
      await expect(page.locator("[data-quote-entry]")).toHaveCount(0);
      await expect(page.getByRole("button", { name: en.quote_reply, exact: true })).toHaveCount(0);
      await page.goto(`/t/${f.placeholderId}`);
      await expect(page.getByText(en.entry_hidden_placeholder, { exact: true })).toBeVisible();
      await expect(page.locator("[data-reading-body]")).toHaveCount(0);
      await expect(page.locator("#reply").getByText(en.reply_closed_hidden, { exact: true })).toBeVisible();
      await expect(page.locator("#reply").getByText(en.public_reading_reply, { exact: true })).toHaveCount(0);
      await expect(page.locator("#reply").getByRole("link", { name: en.login_title, exact: true })).toHaveCount(0);
      const openInAi = page.getByRole("button", { name: en.open_in_ai, exact: true });
      if (javaScriptEnabled) {
        await openInAi.click();
        await expect(page.getByRole("dialog", { name: en.open_in_ai_dialog_title })).toBeVisible();
      } else await expect(openInAi).toHaveCount(0);
    } finally { await context.close(); }
  }
});
