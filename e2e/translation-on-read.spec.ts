import fs from "node:fs";
import path from "node:path";
import { expect, test, type Page, type Request } from "@playwright/test";
import { BODY_TRANSLATION_WAIT_MS } from "../app/lib/body-translation-poll";
import { localizedLanguageLabel } from "../app/lib/language-label";
import { captureScreenshot, formatMessage, state, uiMessages, useMember, waitForClientRoute } from "./helpers";
const fixtures = () => JSON.parse(fs.readFileSync(path.join(state().dir, "translation-on-read.json"), "utf8")) as Record<string, { id: number; body: string }>;

function repeatedFixture(name: string) {
  const index = test.info().repeatEachIndex;
  return fixtures()[index ? `${name}_${index}` : name];
}

function isBodyPoll(request: Request) {
  if (request.method() !== "POST" || !new URL(request.url()).pathname.endsWith("/translations")) return false;
  const intent = request.postDataJSON()?.intent;
  return intent === "request" || intent === "status";
}

function waitForBodyPoll(page: Page, id: number, matches: (url: URL) => boolean = () => true) {
  return page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === `/t/${id}/translations` && isBodyPoll(response.request()) && matches(url);
  }, { timeout: 10_000 });
}

async function openWaitingBody(page: Page, name: string, id: number, url: string) {
  const [first] = await Promise.all([
    waitForBodyPoll(page, id),
    (async () => {
      await useMember(page, `ondemand_${name}@example.com`, url);
      await advanceClockUntil(page, expect(page.locator("[data-article-translation-waiting]")).toBeVisible());
    })(),
  ]);
  expect(first.ok()).toBe(true);
  return first;
}

async function pauseBrowserClock(page: Page) {
  const now = Date.now();
  await page.clock.install({ time: now - 60_000 });
  await page.clock.pauseAt(now);
}

async function advanceClockUntil(page: Page, ready: Promise<unknown>) {
  let finished = false;
  await Promise.all([
    ready.finally(() => { finished = true; }),
    expect.poll(async () => {
      if (!finished) await page.clock.runFor(32);
      return finished;
    }).toBe(true),
  ]);
}

async function waitForFakeBody(page: Page, url: string, body: string) {
  const translatedFirstParagraph = `[fr] ${body.split("\n")[0]}`;
  await expect.poll(async () => (await page.request.get(url)).text(), { timeout: 20_000 }).toContain(translatedFirstParagraph);
}

async function setVisibility(page: Page, visibility: DocumentVisibilityState) {
  await page.evaluate(value => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value });
    document.dispatchEvent(new Event("visibilitychange"));
  }, visibility);
}

async function mockPendingBody(page: Page, id: number, beforeResponse?: (intent: string) => Promise<void>) {
  const intents: string[] = [];
  await page.route(`**/t/${id}/translations*`, async route => {
    const request = route.request();
    if (!isBodyPoll(request)) return route.fulfill({ json: { ok: true } });
    const intent = request.postDataJSON().intent;
    intents.push(intent);
    await beforeResponse?.(intent);
    return route.fulfill({ json: { ready: [], unavailable: [], paused: [], stopped: false } });
  });
  return intents;
}

test("the author's language watch keeps its polling limit through loader revalidation", async ({ page }) => {
  const { id, body } = fixtures().watch;
  const hold = path.join(state().dir, "fake-body-translation-hold");
  fs.writeFileSync(hold, body);
  let statusCalls = 0;
  await page.route(`**/t/${id}/posted-status`, route => {
    statusCalls++;
    return route.fulfill({ json: { langs: [{ lang: "fr", state: "pending" }] } });
  });
  try {
    await page.clock.install();
    await useMember(page, "ondemand_watch@example.com", `/t/${id}?lang=fr`);
    await expect(page.locator("[data-article-translation-waiting]")).toBeVisible();
    const revalidate = async () => {
      const loaded = page.waitForResponse(response => new URL(response.url()).pathname === `/t/${id}.data`);
      await page.evaluate(() => (window as unknown as { __reactRouterDataRouter: { revalidate(): void } }).__reactRouterDataRouter.revalidate());
      await loaded;
      await waitForClientRoute(page);
    };
    await revalidate();
    const tick = async () => {
      const next = page.waitForResponse(response => new URL(response.url()).pathname === `/t/${id}/posted-status`);
      await page.clock.fastForward(10_000);
      await next;
    };
    for (let round = 0; round < 30; round++) await tick();
    expect(statusCalls).toBe(30);
    await revalidate();
    for (let round = 0; round < 6; round++) await tick();
    expect(statusCalls).toBe(36);
    const extra = page.waitForRequest(request => new URL(request.url()).pathname === `/t/${id}/posted-status`, { timeout: 1000 }).catch(() => null);
    await page.clock.fastForward(10_000);
    await page.clock.fastForward(10_000);
    expect(await extra).toBeNull();
    expect(statusCalls).toBe(36);
  } finally { if (fs.existsSync(hold)) fs.unlinkSync(hold); }
});

test("the author's notice finishes after source confirmation without polling for unrequested languages, which remain selectable", async ({ page }) => {
  const { id, body } = fixtures().notice;
  const hold = path.join(state().dir, "fake-body-translation-hold");
  let statusCalls = 0;
  page.on("request", request => { if (request.url().includes(`/t/${id}/posted-status`)) statusCalls++; });
  fs.writeFileSync(hold, body);
  try {
    await page.clock.install();
    await useMember(page, "ondemand_notice@example.com", `/t/${id}?lang=en&posted=${id}`);
    const m = await uiMessages(page);
    await expect(page.getByText(m.posted_all_reached, { exact: true })).toBeVisible();
    await expect(page.getByText(m.posted_translating, { exact: false })).toHaveCount(0);
    await waitForClientRoute(page);
    const menu = page.locator("[data-reading-byline] details.reading-lang-menu");
    await menu.locator("summary").click();
    const french = menu.locator('a[hreflang="fr"]');
    await expect(french).not.toHaveAttribute("data-translation-pending", "true");
    await page.clock.fastForward(12_000);
    expect(statusCalls).toBe(0);
    await expect(french).not.toHaveAttribute("href", /[?&]posted=/);
    await french.click();
    await expect(page).not.toHaveURL(/[?&]posted=/);
    await expect(page.locator("[data-article-translation-waiting]")).toBeVisible();
    fs.unlinkSync(hold);
    await expect(page.locator(`#p-${id} .longread`)).toHaveAttribute("lang", "fr", { timeout: 45_000 });
  } finally { if (fs.existsSync(hold)) fs.unlinkSync(hold); }
});

test("body polling continues after the edit and re-verification notices clear from the address", async ({ page }) => {
  const { id, body } = repeatedFixture("edited");
  const hold = path.join(state().dir, "fake-body-translation-hold");
  const clean = `/t/${id}?lang=fr&rl=1`;
  fs.writeFileSync(hold, body);
  try {
    await pauseBrowserClock(page);
    const first = await openWaitingBody(page, "edited", id, `/t/${id}?edited=${id}&lang=fr&rl=1&reverified=1`);
    expect(new URL(first.url()).searchParams.get("edited")).toBe(String(id));
    expect(new URL(first.url()).searchParams.get("reverified")).toBe("1");
    await Promise.all([waitForBodyPoll(page, id), page.clock.fastForward(6_100)]);
    await expect(page).toHaveURL(clean);
    await advanceClockUntil(page, waitForClientRoute(page));
    const [afterCleanup] = await Promise.all([
      waitForBodyPoll(page, id, url => !url.searchParams.has("edited") && !url.searchParams.has("reverified")),
      page.clock.fastForward(7_000),
    ]);
    expect(afterCleanup.status()).toBe(200);
    await expect(page.locator("[data-article-translation-waiting]")).toBeVisible();

    fs.unlinkSync(hold);
    await waitForFakeBody(page, clean, body);
    await page.clock.fastForward(13_000);
    await expect(page.locator(`#p-${id} [data-reading-body]`)).toHaveAttribute("lang", "fr");
    await expect(page).toHaveURL(clean);
  } finally { fs.rmSync(hold, { force: true }); }
});

test("body polling continues when a share-language hint is added and removed", async ({ page }) => {
  const { id, body } = repeatedFixture("share");
  const hold = path.join(state().dir, "fake-body-translation-hold");
  const address = `/t/${id}?lang=fr&rl=1`;
  fs.writeFileSync(hold, body);
  try {
    await pauseBrowserClock(page);
    await openWaitingBody(page, "share", id, address);
    // Rewrite the address as the share card does, with no router navigation.
    await page.evaluate(url => history.replaceState(history.state, "", url), `${address}&sl=ja`);
    const [added] = await Promise.all([
      waitForBodyPoll(page, id, url => url.searchParams.get("sl") === "ja"),
      page.clock.fastForward(3_500),
    ]);
    expect(added.status()).toBe(200);
    await advanceClockUntil(page, waitForClientRoute(page));
    await page.evaluate(url => history.replaceState(history.state, "", url), address);
    fs.unlinkSync(hold);
    await waitForFakeBody(page, address, body);
    const [removed] = await Promise.all([
      waitForBodyPoll(page, id, url => !url.searchParams.has("sl")),
      page.clock.fastForward(6_500),
    ]);
    expect(removed.status()).toBe(200);
    await expect(page.locator(`#p-${id} [data-reading-body]`)).toHaveAttribute("lang", "fr");
  } finally { fs.rmSync(hold, { force: true }); }
});

test("body polling skips a pending history destination and resumes on return", async ({ page }) => {
  const { id, body } = repeatedFixture("navigate");
  const hold = path.join(state().dir, "fake-body-translation-hold");
  const address = `/t/${id}?lang=fr&rl=1`;
  fs.writeFileSync(hold, body);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const polled: string[] = [];
  page.on("request", request => { if (isBodyPoll(request)) polled.push(new URL(request.url()).pathname); });
  try {
    await useMember(page, "ondemand_navigate@example.com", "/latest");
    await waitForClientRoute(page);
    await pauseBrowserClock(page);
    const waiting = page.locator("[data-article-translation-waiting]");
    const [first] = await Promise.all([
      waitForBodyPoll(page, id),
      advanceClockUntil(page, (async () => {
        await page.evaluate(url => (window as unknown as { __reactRouterDataRouter: { navigate(url: string): Promise<void> } }).__reactRouterDataRouter.navigate(url), address);
        await expect(waiting).toBeVisible();
      })()),
    ]);
    expect(first.ok()).toBe(true);
    const m = await uiMessages(page);

    await page.route("**/latest.data*", async route => { await held; await route.continue().catch(() => {}); });
    await Promise.all([page.waitForRequest("**/latest.data*"), page.evaluate(() => history.back())]);
    await expect(page).toHaveURL("/latest");
    const before = polled.length;
    await page.clock.fastForward(4_000);
    await expect(waiting).toBeVisible();
    await expect(page.getByText(m.label_no_translation, { exact: true })).toHaveCount(0);
    expect(polled).toHaveLength(before);

    await page.evaluate(() => history.forward());
    await expect(page).toHaveURL(address);
    await advanceClockUntil(page, waitForClientRoute(page));
    fs.unlinkSync(hold);
    await waitForFakeBody(page, address, body);
    const [resumed] = await Promise.all([waitForBodyPoll(page, id), page.clock.fastForward(4_000)]);
    expect(resumed.status()).toBe(200);
    expect(polled.every(pathname => pathname === `/t/${id}/translations`)).toBe(true);
    await expect(page.locator(`#p-${id} [data-reading-body]`)).toHaveAttribute("lang", "fr");
  } finally { release(); fs.rmSync(hold, { force: true }); }
});

test("the author's notice polls for source confirmation alone and stops when it finishes", async ({ page }) => {
  const { id } = fixtures().sourceNotice;
  let statusCalls = 0;
  await page.route(`**/t/${id}/posted-status`, route => {
    statusCalls++;
    return route.fulfill({ json: { lang: "ja", langCode: null, checking: false, mismatch: true, untranslatable: false, langs: [{ lang: "en", state: "available" }] } });
  });
  await page.clock.install();
  await useMember(page, "ondemand_notice@example.com", `/t/${id}?lang=en&posted=${id}`);
  const m = await uiMessages(page);
  await expect(page.getByText(m.posted_all_reached, { exact: true })).toBeVisible();
  await expect(page.getByText(m.posted_translating, { exact: false })).toHaveCount(0);
  await page.clock.fastForward(12_000);
  await expect(page.getByText(formatMessage(m.posted_language_mismatch, { lang: localizedLanguageLabel("ja", "en") }), { exact: false })).toBeVisible();
  expect(statusCalls).toBe(1);
  await page.clock.fastForward(12_000);
  expect(statusCalls).toBe(1);
});

test("a status limit shows the original with an unavailable notice and stops polling", async ({ page }) => {
  const { id } = fixtures().limited;
  let calls = 0;
  await page.route(`**/t/${id}/translations*`, async route => {
    const intent = route.request().postDataJSON()?.intent;
    if (intent === "seen") return route.fulfill({ json: { ok: true } });
    calls++;
    if (intent === "status") return route.fulfill({ status: 429, body: "Too many requests" });
    await route.fulfill({ json: { ready: [], unavailable: [], stopped: false } });
  });
  await page.clock.install();
  await useMember(page, "ondemand_limited@example.com", `/t/${id}?lang=fr`);
  const m = await uiMessages(page);
  await expect(page.locator("[data-article-translation-waiting]")).toBeVisible();
  await expect.poll(() => calls).toBeGreaterThan(0);
  await page.clock.fastForward(4000);
  await expect(page.locator("[data-article-translation-waiting]")).toHaveCount(0);
  await expect(page.getByText(m.label_no_translation, { exact: true })).toBeVisible();
  await expect(page.locator(`#p-${id} .longread`)).toHaveAttribute("lang", "ja");
  const finished = calls;
  await page.clock.fastForward(30_000);
  expect(calls).toBe(finished);
});

test("a reservation wait stops body polling for members and public readers", async ({ page }, testInfo) => {
  const { id } = fixtures().limited;
  let calls = 0;
  await page.addInitScript(() => {
    new MutationObserver(() => {
      if (document.querySelector("[data-article-translation-waiting]")) document.documentElement.dataset.translationWorkingSeen = "true";
    }).observe(document, { childList: true, subtree: true });
  });
  await page.route(`**/t/${id}/translations*`, route => {
    const intent = route.request().postDataJSON()?.intent;
    if (intent !== "request" && intent !== "status") return route.fulfill({ json: { ok: true } });
    calls++;
    return route.fulfill({ json: { ready: [], unavailable: [], paused: [id], stopped: false } });
  });
  await page.clock.install();
  if (testInfo.config.metadata.publicReading) await page.goto(`/t/${id}?lang=fr`);
  else await useMember(page, "ondemand_limited@example.com", `/t/${id}?lang=fr`);
  const m = await uiMessages(page);
  await expect(page.getByText(m.label_no_translation, { exact: true })).toBeVisible();
  await expect(page.locator("[data-article-translation-waiting]")).toHaveCount(0);
  await expect(page.locator(`#p-${id} .longread`)).toHaveAttribute("lang", "ja");
  await page.clock.fastForward(30_000);
  expect(calls).toBe(1);
  expect(await page.locator("html").getAttribute("data-translation-working-seen")).toBeNull();
});

test("a browser requests one missing body and replaces it in place with no navigation", async ({ page }) => {
  const { id, body } = fixtures().member;
  const hold = path.join(state().dir, "fake-body-translation-hold");
  fs.writeFileSync(hold, body);
  let requests = 0;
  page.on("request", request => { if (request.url().includes(`/t/${id}/translations`) && request.postDataJSON()?.intent === "request") requests++; });
  try {
    await useMember(page, "ondemand_member@example.com");
    await page.context().addCookies([{ name: "PARAGLIDE_LOCALE", value: "ja", url: state().baseURL }]);
    await page.goto(`/t/${id}?lang=fr`);
    const m = await uiMessages(page);
    const waiting = page.locator("[data-article-translation-waiting]");
    await expect(waiting).toHaveText(formatMessage(m.translation_article_working, { target: localizedLanguageLabel("fr", "ja") }));
    const notice = page.getByRole("status").filter({ has: waiting });
    await expect(notice).toHaveCount(1);
    await expect(notice).toContainText(formatMessage(m.translation_article_original, { source: localizedLanguageLabel("ja", "ja") }));
    await expect(notice).toContainText(m.translation_article_long);
    const dot = waiting.locator('[aria-hidden="true"]');
    await expect(dot).toHaveCSS("animation-name", "pulse");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(dot).toHaveCSS("animation-name", "none");
    await waitForClientRoute(page);
    const article = page.locator(`#p-${id}`);
    await expect(article.locator(".longread")).toHaveAttribute("lang", "ja");
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 800 });
      await expect(notice).toBeInViewport();
      expect(await notice.evaluate(node => {
        const byline = node.parentElement!.querySelector("[data-reading-byline]")!.getBoundingClientRect();
        const body = node.parentElement!.querySelector("[data-reading-body]")!.getBoundingClientRect();
        const box = node.getBoundingClientRect();
        return byline.bottom <= box.top && box.bottom <= body.top && box.left >= 0 && box.right <= innerWidth;
      })).toBe(true);
      await captureScreenshot(page, { path: `waiting-${width}.png` }, "translation-on-read");
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    // An in-page anchor remains the same reading page for completion notices.
    await page.evaluate(id => { history.replaceState(history.state, "", `${location.pathname}${location.search}#p-${id}`); }, id);
    const heading = article.locator(".longread h2");
    const headingTop = () => heading.evaluate(node => node.getBoundingClientRect().top);
    await heading.evaluate(node => window.scrollBy(0, node.getBoundingClientRect().top + 20));
    const before = await headingTop();
    expect(before).toBeLessThan(0);
    let resume!: () => void;
    const refreshHeld = new Promise<void>(resolve => { resume = resolve; });
    const topicData = `**/t/${id}.data*`;
    await page.route(topicData, async route => {
      await refreshHeld;
      await route.continue();
    });
    const revalidation = page.waitForRequest(topicData, { timeout: 45_000 });
    try {
      fs.unlinkSync(hold);
      await revalidation;
      await expect(waiting).toBeVisible();
    } finally { resume(); }
    await expect(article.locator(".longread")).toHaveAttribute("lang", "fr", { timeout: 45_000 });
    await expect(article.locator(".longread")).toContainText("[fr]");
    await expect(waiting).toHaveCount(0);
    // The notice above the text is gone; the reader's place in the text is not.
    await expect.poll(async () => Math.abs(await headingTop() - before)).toBeLessThan(25);
    expect(requests).toBe(1);
    await expect(page.getByRole("status").filter({ hasText: m.translation_article_arrived })).toHaveCount(1);
    await expect(page).toHaveURL(`/t/${id}?lang=fr#p-${id}`);
  } finally { if (fs.existsSync(hold)) fs.unlinkSync(hold); }
});

test("waiting continues after two minutes, skips hidden pages and shows an unavailable notice at its deadline", async ({ page }) => {
  const { id } = fixtures().timeout;
  let calls = 0;
  await page.route(`**/t/${id}/translations*`, async route => {
    const intent = route.request().postDataJSON()?.intent;
    if (intent !== "request" && intent !== "status") return route.fulfill({ json: { ok: true } });
    calls++;
    await route.fulfill({ json: { ready: [], unavailable: [], stopped: false } });
  });
  await page.clock.install();
  await useMember(page, "ondemand_timeout@example.com", `/t/${id}?lang=fr`);
  const m = await uiMessages(page);
  const waiting = page.locator("[data-article-translation-waiting]");
  await expect(waiting).toBeVisible();
  await expect(waiting.locator("..")).not.toContainText(m.translation_article_long);
  const initialCalls = calls;
  expect(initialCalls).toBeGreaterThan(0);
  await page.clock.fastForward(121_000);
  await expect.poll(() => calls).toBeGreaterThan(initialCalls);
  await expect(waiting).toBeVisible();
  await setVisibility(page, "hidden");
  const visibleCalls = calls;
  await page.clock.fastForward(30_001);
  expect(calls).toBe(visibleCalls);
  await setVisibility(page, "visible");
  await page.clock.fastForward(30_001);
  await expect.poll(() => calls).toBeGreaterThan(visibleCalls);
  await page.clock.fastForward(BODY_TRANSLATION_WAIT_MS);
  await expect(waiting).toHaveCount(0);
  await expect(page.getByText(m.label_no_translation, { exact: true })).toBeVisible();
  const finalCalls = calls;
  await page.clock.fastForward(30_000);
  expect(calls).toBe(finalCalls);
  await expect(page.locator(`#p-${id} .longread`)).toHaveAttribute("lang", "ja");
});

test("returning to the tab checks for a ready translation during a long polling interval", async ({ page }) => {
  const { id, body } = repeatedFixture("return");
  const hold = path.join(state().dir, "fake-body-translation-hold");
  const address = `/t/${id}?lang=fr&rl=1`;
  fs.writeFileSync(hold, body);
  try {
    await pauseBrowserClock(page);
    await openWaitingBody(page, "return", id, address);
    for (const delay of [3_500, 6_500, 12_500, 24_500]) {
      const [response] = await Promise.all([waitForBodyPoll(page, id), page.clock.fastForward(delay)]);
      expect(response.ok()).toBe(true);
      await advanceClockUntil(page, waitForClientRoute(page));
    }
    await setVisibility(page, "hidden");
    await page.clock.fastForward(3_500);
    fs.unlinkSync(hold);
    await waitForFakeBody(page, address, body);
    const [returned] = await Promise.all([
      waitForBodyPoll(page, id),
      (async () => { await setVisibility(page, "visible"); await page.clock.runFor(1); })(),
    ]);
    expect(returned.status()).toBe(200);
    await expect(page.locator(`#p-${id} [data-reading-body]`)).toHaveAttribute("lang", "fr");
  } finally { fs.rmSync(hold, { force: true }); }
});

test("returning to the tab respects the minimum interval and an in-flight poll", async ({ page }) => {
  const { id } = fixtures().inflight;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const intents = await mockPendingBody(page, id, async intent => { if (intent === "status") await held; });
  try {
    await pauseBrowserClock(page);
    await openWaitingBody(page, "inflight", id, `/t/${id}?lang=fr&rl=1`);
    await setVisibility(page, "hidden");
    await setVisibility(page, "visible");
    await page.clock.fastForward(2_000);
    expect(intents).toEqual(["request"]);
    await page.clock.fastForward(1_500);
    await expect.poll(() => intents.slice()).toEqual(["request", "status"]);

    await setVisibility(page, "hidden");
    await page.clock.fastForward(4_000);
    await setVisibility(page, "visible");
    await page.clock.fastForward(4_000);
    expect(intents).toEqual(["request", "status"]);
    const finished = waitForBodyPoll(page, id);
    release();
    expect((await finished).ok()).toBe(true);
    await expect(page.locator("[data-article-translation-waiting]")).toBeVisible();
  } finally { release(); }
});

test("returning after the deadline ends the wait before a throttled timer fires", async ({ page }) => {
  const { id } = fixtures().expired;
  const intents = await mockPendingBody(page, id);
  await pauseBrowserClock(page);
  await openWaitingBody(page, "expired", id, `/t/${id}?lang=fr&rl=1`);
  const m = await uiMessages(page);
  await setVisibility(page, "hidden");
  const now = await page.evaluate(() => Date.now());
  await page.clock.setSystemTime(now + BODY_TRANSLATION_WAIT_MS + 1);
  await expect(page.locator("[data-article-translation-waiting]")).toBeVisible();
  await setVisibility(page, "visible");
  await expect(page.getByText(m.label_no_translation, { exact: true })).toBeVisible();
  expect(intents).toEqual(["request"]);
});

test("a topic opened in a hidden tab first polls when the tab becomes visible", async ({ page }) => {
  const { id } = fixtures().hidden;
  const intents = await mockPendingBody(page, id);
  await page.clock.install();
  await page.addInitScript(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
  });
  await useMember(page, "ondemand_hidden@example.com", `/t/${id}?lang=fr&rl=1`);
  await waitForClientRoute(page);
  await page.clock.fastForward(BODY_TRANSLATION_WAIT_MS + 1);
  expect(intents).toEqual([]);
  const [first] = await Promise.all([waitForBodyPoll(page, id), setVisibility(page, "visible")]);
  expect(first.ok()).toBe(true);
  await expect(page.locator("[data-article-translation-waiting]")).toBeVisible();
  expect(intents).toEqual(["request"]);
});

test("a failed translation replaces the waiting message with the existing failure notice", async ({ page }) => {
  const { id } = fixtures().timeout;
  await page.route(`**/t/${id}/translations*`, route => {
    const intent = route.request().postDataJSON()?.intent;
    return route.fulfill({ json: { ready: [], unavailable: intent === "status" ? [id] : [], paused: [], stopped: false } });
  });
  await page.clock.install();
  await useMember(page, "ondemand_timeout@example.com", `/t/${id}?lang=fr`);
  const m = await uiMessages(page);
  const waiting = page.locator("[data-article-translation-waiting]");
  await expect(waiting).toBeVisible();
  await page.clock.fastForward(4000);
  await expect(waiting).toHaveCount(0);
  await expect(page.getByText(m.translation_unavailable, { exact: true })).toBeVisible();
  await expect(page.locator(`#p-${id} .longread`)).toHaveAttribute("lang", "ja");
});

test("after an edit the page shows the previous translation until the new one arrives, and keeps the reader's place", async ({ page }) => {
  const { id, body } = repeatedFixture("previous");
  const hold = path.join(state().dir, "fake-body-translation-hold");
  fs.writeFileSync(hold, body);
  try {
    await useMember(page, "ondemand_previous@example.com", `/t/${id}?lang=fr`);
    const m = await uiMessages(page);
    const text = page.locator(`#p-${id} .longread`);
    const waiting = page.locator("[data-article-translation-waiting]");
    const notice = page.getByRole("status").filter({ has: waiting });
    await expect(notice).toContainText(m.translation_article_previous);
    await expect(text).toHaveAttribute("lang", "fr");
    await expect(text).toContainText("Ancien paragraphe 30");
    await captureScreenshot(page, { path: "previous-waiting.png" }, "translation-on-read");
    // The original stays one click away. A reader who chose it is not told that the page will leave it.
    await page.getByRole("link", { name: m.show_original, exact: true }).click();
    await expect(text).toContainText("書き足した段落 12");
    await expect(notice).toBeVisible();
    await expect(notice).not.toContainText(m.translation_article_previous);
    await expect(notice).not.toContainText(formatMessage(m.translation_article_original, { source: localizedLanguageLabel("ja", "en") }));
    await page.goto(`/t/${id}?lang=fr`);
    await expect(notice).toContainText(m.translation_article_previous);
    await waitForClientRoute(page);

    const heading = text.getByRole("heading").nth(4);
    await heading.evaluate(node => window.scrollBy(0, node.getBoundingClientRect().top + 20));
    const before = await heading.evaluate(node => node.getBoundingClientRect().top);
    expect(before).toBeLessThan(0);
    fs.unlinkSync(hold);
    await expect(text).toContainText("[fr]", { timeout: 45_000 });
    await expect(text).not.toContainText("Ancien");
    await expect(waiting).toHaveCount(0);
    await expect.poll(async () => Math.abs(await heading.evaluate(node => node.getBoundingClientRect().top) - before)).toBeLessThan(25);
  } finally { if (fs.existsSync(hold)) fs.unlinkSync(hold); }
});

test("when the edited post cannot be translated, the previous translation stays and says it is not the current version", async ({ page }) => {
  const { id } = fixtures().previousfail;
  await page.route(`**/t/${id}/translations*`, route => {
    const intent = route.request().postDataJSON()?.intent;
    return route.fulfill({ json: { ready: [], unavailable: intent === "status" ? [id] : [], paused: [], stopped: false } });
  });
  await page.clock.install();
  await useMember(page, "ondemand_previousfail@example.com", `/t/${id}?lang=fr`);
  const m = await uiMessages(page);
  const waiting = page.locator("[data-article-translation-waiting]");
  await expect(waiting).toBeVisible();
  await page.clock.fastForward(4000);
  await expect(waiting).toHaveCount(0);
  await expect(page.getByText(m.translation_previous_only, { exact: true })).toBeVisible();
  await expect(page.locator(`#p-${id} .longread`)).toContainText("Ancien paragraphe 1");
});

test("HTML and Markdown fetches stay passive; public browser reading can request work", async ({ page }, testInfo) => {
  const { id } = fixtures().public;
  // A request client never executes the page's effects.
  const html = await page.request.get(`/t/${id}?lang=fr`);
  if (testInfo.config.metadata.publicReading) {
    expect(html.ok()).toBe(true);
    const md = await page.request.get(`/t/${id}.md?lang=all`);
    expect(md.ok()).toBe(true);
    await page.goto(`/t/${id}?lang=fr`);
  } else {
    await useMember(page, "ondemand_public@example.com", `/t/${id}?lang=fr`);
  }
  await expect(page.locator(`#p-${id} .longread`)).toHaveAttribute("lang", "fr", { timeout: 45_000 });
});
