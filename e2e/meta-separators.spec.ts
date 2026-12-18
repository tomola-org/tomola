import fs from "node:fs";
import path from "node:path";
import { expect, test, type Locator } from "@playwright/test";
import { enMessages, formatMessage, openUserMenu, state, useMember, visitListRow, waitForClientRoute } from "./helpers";

async function expectWordBoundaries(row: Locator) {
  const items = row.locator(".topic-row-meta [data-meta-item]");
  expect(await items.count()).toBeGreaterThan(0);
  const structure = await items.evaluateAll(nodes => nodes.map(item => {
    const space = item.firstElementChild;
    return item.getBoundingClientRect().width > 0 && space?.textContent === " "
      && getComputedStyle(space).position === "absolute" && !space.hasAttribute("aria-hidden");
  }));
  expect(structure).toEqual(structure.map(() => true));

  const collisions = await row.evaluate(element => {
    const within = [...element.querySelectorAll(".topic-title, [data-meta-item]")];
    return within.flatMap((item, index) => within.slice(index + 1).flatMap(other => {
      const overlap = [...item.getClientRects()].some(a => [...other.getClientRects()].some(b =>
        Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5));
      return overlap ? [[item.getAttribute("data-meta-item") ?? "title", other.getAttribute("data-meta-item")]] : [];
    }));
  });
  expect(collisions).toEqual([]);
}

async function expectSharedColumns(rich: Locator, plain: Locator) {
  const horizontal = (row: Locator) => row.locator('[data-meta-item="replies"]').evaluate(element => element.getBoundingClientRect().right);
  expect(await horizontal(rich)).toEqual(await horizontal(plain));
}

async function expectWrappedAuthor(row: Locator, wrappedTitle: boolean) {
  const layout = await row.evaluate(row => {
    const title = row.querySelector(".topic-title")!;
    const name = row.querySelector('[data-meta-item="author"] bdi')!;
    const lines = (element: Element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return [...range.getClientRects()];
    };
    const baseline = (element: Element, first: boolean) => {
      const probe = document.createElement("span");
      probe.style.cssText = "display:inline-block; inline-size:0; block-size:0";
      if (first) element.prepend(probe);
      else element.append(probe);
      const position = probe.getBoundingClientRect().bottom;
      probe.remove();
      return position;
    };
    const titleLines = lines(title), nameLines = lines(name);
    const titleBaseline = baseline(title, false), authorBaseline = baseline(name, true);
    const metadataTop = row.querySelector('[data-meta-item="date"]')!.getBoundingClientRect().top;
    const titleTop = titleLines[0].top - row.getBoundingClientRect().top;
    const nameText = name.firstChild as Text;
    const originalName = nameText.data;
    nameText.data = originalName.split(" ")[0];
    const shortNameTitleTop = lines(title)[0].top - row.getBoundingClientRect().top;
    nameText.data = originalName;
    return {
      titleLines: new Set(titleLines.map(rect => rect.top)).size,
      nameLines: new Set(nameLines.map(rect => rect.top)).size,
      titleBaseline, authorBaseline, titleTop, shortNameTitleTop,
      nameBottom: Math.max(...nameLines.map(rect => rect.bottom)), metadataTop,
    };
  });
  if (wrappedTitle) expect(layout.titleLines).toBeGreaterThan(1);
  else expect(layout.titleLines).toBe(1);
  expect(layout.nameLines).toBeGreaterThan(1);
  expect(Math.abs(layout.authorBaseline - layout.titleBaseline)).toBeLessThan(1);
  expect(Math.abs(layout.titleTop - layout.shortNameTitleTop)).toBeLessThan(1);
  expect(layout.nameBottom).toBeLessThanOrEqual(layout.metadataTop + 1);
}

async function expectNarrowOrder(row: Locator) {
  const author = (await row.locator('[data-meta-item="author"]').boundingBox())!;
  const date = (await row.locator("time").boundingBox())!;
  if (author.y + author.height > date.y) {
    expect(author.x + author.width).toBeLessThanOrEqual(date.x);
  } else {
    expect(author.y).toBeLessThan(date.y);
  }
}

test("list metadata separates optional items and stays readable when it wraps", async ({ page, browser }) => {
  test.skip(!process.env.E2E_PUBLIC_READING && process.env.E2E_VILLAGES !== "1", "The rich metadata fixture requires villages.");
  const fixture: { rich: number; plain: number } = JSON.parse(fs.readFileSync(path.join(state().dir, "meta-separators.json"), "utf8"));
  await useMember(page, "listmeta_reader@example.com");
  let richHome = "";
  for (const [name, id] of Object.entries(fixture)) {
    const row = page.locator(`#q-${id}`);
    await visitListRow(page, "/?lang=en", row);
    if (name === "rich") richHome = page.url();
    for (const width of [1366, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await expectWordBoundaries(row);
      const duration = row.locator('[data-meta-item="reading-time"]');
      if (name === "rich") await expect(duration).toHaveText(formatMessage(enMessages.reading_minutes, { minutes: "3" }));
      else await expect(duration).toHaveCount(0);
      const village = row.locator('a[href="/v/meta-separators"]');
      await expect(village).toHaveCount(name === "rich" ? 1 : 0);
      await expect(row.locator(".sr-only").filter({ hasText: /\S/ })).toHaveCount(name === "rich" ? 1 : 0);
      if (name === "rich") {
        await expect(village).toHaveAttribute("title", await village.innerText());
        expect(await village.evaluate(link => link.scrollWidth > link.clientWidth)).toBe(true);
        const image = village.locator("img");
        await expect(image).toBeVisible();
        await expect(image).toHaveAttribute("alt", "");
        const imageBounds = await village.evaluate(link => {
          const box = link.getBoundingClientRect();
          const image = link.querySelector("img")!.getBoundingClientRect();
          return { above: box.top - image.top, below: image.bottom - box.bottom };
        });
        expect(imageBounds.above).toBeLessThan(0.1);
        expect(imageBounds.below).toBeLessThan(0.1);
        expect(await village.evaluate(link => {
          const image = link.querySelector("img")!;
          const height = link.getBoundingClientRect().height;
          image.style.display = "none";
          const plainHeight = link.getBoundingClientRect().height;
          image.style.removeProperty("display");
          return height === plainHeight;
        })).toBe(true);
        await expect(row.getByText(formatMessage(enMessages.label_from_lang_machine, { lang: enMessages.language_name_ja }), { exact: true })).toBeVisible();
        expect(await row.locator("[data-meta-item]").count()).toBeGreaterThan(4);
        if (width === 1366) {
          const villageBox = (await row.locator('[data-meta-item="village"]').boundingBox())!;
          const date = (await row.locator('[data-meta-item="date"]').boundingBox())!;
          if (villageBox.y + villageBox.height > date.y) expect(villageBox.x + villageBox.width).toBeLessThanOrEqual(date.x);
          else expect(villageBox.y).toBeLessThan(date.y);
        }
        if (width === 390) {
          const lines = await row.locator("[data-meta-item]").evaluateAll(items => new Set(items.map(item => item.getBoundingClientRect().top)).size);
          expect(lines).toBeGreaterThan(1);
        }
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
  }
  const latestRow = page.locator(`#q-${fixture.rich}`);
  await visitListRow(page, "/latest?lang=en", latestRow);
  const plainRow = latestRow.locator("..").locator(`#q-${fixture.plain}`);
  await expect(plainRow).toBeVisible();
  let wideText = "";
  for (const width of [1366, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(() => document.fonts.ready.then(() => true));
    await expectWordBoundaries(latestRow);
    await expect(latestRow.locator('[data-meta-item="translation"] [data-slot="badge"]')).toHaveCount(1);
    const text = (await latestRow.innerText()).replace(/\s+/g, "");
    if (width === 1366) {
      await expectSharedColumns(latestRow, plainRow);
      await expectWrappedAuthor(latestRow, true);
      await expectWrappedAuthor(plainRow, false);
      const titleLink = latestRow.locator(".topic-title");
      const leaders = await titleLink.evaluate(title => {
        const heading = title.parentElement!;
        const matching = getComputedStyle(heading, "::after").content;
        const link = getComputedStyle(title, "::after").content;
        heading.dir = getComputedStyle(heading).direction === "ltr" ? "rtl" : "ltr";
        const opposite = getComputedStyle(heading, "::after").content;
        heading.dir = "auto";
        title.setAttribute("data-remark", "true");
        const remark = getComputedStyle(heading, "::after").content;
        title.removeAttribute("data-remark");
        return { matching, link, opposite, remark };
      });
      expect(leaders).toEqual({ matching: '""', link: "none", opposite: "none", remark: "none" });
      const focusedTitle = plainRow.locator(".topic-title");
      await focusedTitle.focus();
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Tab");
      await expect(focusedTitle).toBeFocused();
      const outlineRoom = await focusedTitle.evaluate(title => {
        const style = getComputedStyle(title);
        const heading = title.parentElement!.getBoundingClientRect();
        const link = title.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(title);
        return {
          visible: title.matches(":focus-visible") && style.outlineStyle !== "none",
          room: link.left - heading.left - parseFloat(style.outlineWidth) - parseFloat(style.outlineOffset),
          extraWidth: link.right - range.getBoundingClientRect().right,
        };
      });
      expect(outlineRoom.visible).toBe(true);
      expect(outlineRoom.room).toBeGreaterThanOrEqual(-0.1);
      expect(outlineRoom.extraWidth).toBeLessThan(1);
      wideText = text;
    } else {
      await expectNarrowOrder(latestRow);
      expect(text).toBe(wideText);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  if (test.info().config.metadata.publicReading) {
    const guest = await browser.newContext({ viewport: { width: 1366, height: 900 } });
    try {
      const guestPage = await guest.newPage();
      const row = guestPage.locator(`#q-${fixture.plain}`);
      await visitListRow(guestPage, "/latest?lang=en", row);
      await guestPage.evaluate(() => document.fonts.ready.then(() => true));
      await expect(row.locator('[data-meta-item="author"] a')).toHaveCount(0);
      await expectWrappedAuthor(row, false);
    } finally { await guest.close(); }
  }
  for (const locale of ["en", "ja"]) {
    if (locale === "ja") {
      const menu = await openUserMenu(page);
      await menu.getByRole("menuitem", { name: enMessages.nav_language, exact: true }).click();
      await page.getByRole("menuitemradio", { name: "日本語", exact: true }).click();
    }
    await expect(page.locator("html")).toHaveAttribute("lang", locale);
    await page.goto(richHome);
    await waitForClientRoute(page);
    for (const width of [1366, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await expectWordBoundaries(page.locator(`#q-${fixture.rich}`));
      await page.locator(`#q-${fixture.rich}`).scrollIntoViewIfNeeded();
      if (process.env.E2E_EVIDENCE_DIR) {
        fs.mkdirSync(process.env.E2E_EVIDENCE_DIR, { recursive: true });
        await page.screenshot({ path: path.join(process.env.E2E_EVIDENCE_DIR, `home-${locale}-${width}.png`), animations: "disabled" });
      }
    }
  }
});

test("replies reach the author column edge when the list has no insightful counts", async ({ page }) => {
  const id: number = JSON.parse(fs.readFileSync(path.join(state().dir, "meta-end.json"), "utf8"));
  await page.setViewportSize({ width: 1366, height: 900 });
  await useMember(page, "listmeta_edge_writer@example.com", "/saved?lang=en");
  const row = page.locator(`#q-${id}`);
  const author = row.locator('[data-meta-item="author"]');
  const replies = row.locator('[data-meta-item="replies"]');
  await expect(row).toBeVisible();
  await expect(row.locator("..").locator('[data-meta-item="insightful"]')).toHaveCount(0);
  await expect(replies).toBeVisible();
  await expect(author).toBeVisible();
  const [replyBox, authorBox] = await Promise.all([replies.boundingBox(), author.boundingBox()]);
  expect(replyBox!.x + replyBox!.width).toBeCloseTo(authorBox!.x + authorBox!.width, 0);
});
