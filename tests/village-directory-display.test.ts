import { expect, it, vi } from "vitest";
import Villages from "~/routes/villages";
import { renderInRouter } from "./helpers/render-in-router";
import { m } from "~/paraglide/messages.js";
import { routeElement } from "./helpers/route-fixtures";
vi.mock("~/paraglide/messages.js", async () => ({ m: (await import("./helpers/messages-json")).jsonMessages() }));
const villages: Parameters<typeof Villages>[0]["loaderData"]["villages"] = [
  { slug: "en", language: "en", name: "English", description: "", kind: "open", joined: true },
  { slug: "joined-club", language: null, name: "Joined club", description: "", kind: "open", joined: true },
  { slug: "ja", language: "ja", name: "Japanese", description: "", kind: "open", joined: false },
  { slug: "another-club", language: null, name: "Another club", description: "", kind: "open", joined: false },
];
it("lists joined villages first and folds only unjoined language villages", async () => {
  const html = await renderInRouter(() => routeElement(Villages, { loaderData: { member: true, invites: [], villages } }));
  const joined = html.indexOf(m.villages_joined_heading());
  const others = html.indexOf(m.villages_others_heading());
  expect(joined).toBeGreaterThan(0); expect(others).toBeGreaterThan(joined);
  expect(html.indexOf('href="/v/joined-club"')).toBeLessThan(html.indexOf('href="/v/en"'));
  expect(html.indexOf('href="/v/en"')).toBeLessThan(others);
  expect(html.indexOf('href="/v/joined-club"')).toBeLessThan(others);
  expect(html.indexOf('href="/v/another-club"')).toBeGreaterThan(others);
  expect(html.indexOf('href="/v/another-club"')).toBeLessThan(html.indexOf('href="/v/ja"'));
  for (const village of villages) expect(html.split(`href="/v/${village.slug}"`)).toHaveLength(2);
  const details = html.match(/<details\b[^>]*>[\s\S]*?<\/details>/g) ?? [];
  expect(details).toHaveLength(1);
  expect(details[0]).not.toMatch(/^<details\b[^>]*\sopen(?:[=\s>])/);
  expect(details[0]).toContain('href="/v/ja"');
  for (const slug of ["en", "joined-club", "another-club"]) expect(details[0]).not.toContain(`href="/v/${slug}"`);
});
it("shows the posting badge only on the invitation-based public village row", async () => {
  const invited = { slug: "invited-club", language: null, name: "Invited club", description: "", kind: "invite_public" as const, joined: false };
  const html = await renderInRouter(() => routeElement(Villages, { loaderData: { member: true, invites: [], villages: [...villages, invited] } }));
  const rows = html.match(/<li\b[^>]*>[\s\S]*?<\/li>/g) ?? [];
  const invitedRow = rows.find(row => row.includes('href="/v/invited-club"'));
  const badge = `>${m.village_invite_only()}</span>`;
  expect(invitedRow).toContain(`title="${m.village_invite_only_help()}"`);
  expect(rows.filter(row => row.includes(badge))).toEqual([invitedRow]);
  expect(html).not.toContain(`>${m.village_open()}</span>`);
});
it("folds all language villages after human villages for guests without adding headings or membership controls", async () => {
  const html = await renderInRouter(() => routeElement(Villages, { loaderData: { member: false, invites: [], villages: villages.map(({ joined, ...village }) => village) } }));
  expect(html).not.toContain(`>${m.villages_joined_heading()}</h2>`);
  expect(html).not.toContain(`>${m.villages_others_heading()}</h2>`);
  expect(html.indexOf('href="/v/another-club"')).toBeLessThan(html.indexOf('href="/v/ja"'));
  expect(html).not.toContain('href="/villages/new"');
  const details = html.match(/<details\b[^>]*>[\s\S]*?<\/details>/g) ?? [];
  expect(details).toHaveLength(1);
  expect(details[0]).not.toMatch(/^<details\b[^>]*\sopen(?:[=\s>])/);
  for (const slug of ["en", "ja"]) expect(details[0]).toContain(`href="/v/${slug}"`);
  for (const slug of ["joined-club", "another-club"]) expect(details[0]).not.toContain(`href="/v/${slug}"`);
});
it.each([false, true])("opens the language village group when there are no other visible villages (member: %s)", async member => {
  const onlyLanguages = villages.filter(village => village.language).map(village => ({ ...village, joined: false }));
  const html = await renderInRouter(() => routeElement(Villages, { loaderData: { member, invites: [], villages: onlyLanguages } }));
  const details = html.match(/<details\b[^>]*>[\s\S]*?<\/details>/g) ?? [];
  expect(details).toHaveLength(1);
  expect(details[0]).toMatch(/^<details\b[^>]*\sopen(?:[=\s>])/);
  for (const slug of ["en", "ja"]) expect(details[0]).toContain(`href="/v/${slug}"`);
});
it("keeps unjoined language villages folded when a joined language village is the only other row", async () => {
  const html = await renderInRouter(() => routeElement(Villages, { loaderData: { member: true, invites: [], villages: villages.filter(village => village.language) } }));
  const details = html.match(/<details\b[^>]*>[\s\S]*?<\/details>/g) ?? [];
  expect(details).toHaveLength(1);
  expect(details[0]).not.toMatch(/^<details\b[^>]*\sopen(?:[=\s>])/);
  expect(details[0]).toContain('href="/v/ja"');
  expect(details[0]).not.toContain('href="/v/en"');
  expect(html).toContain('href="/v/en"');
});
it("describes a language village by the sentence an operator wrote, and by nothing when only its name would be repeated", async () => {
  const written = "A sentence an operator wrote for this village.";
  const html = await renderInRouter(() => routeElement(Villages, { loaderData: { member: false, invites: [], villages: villages.map(({ joined, ...village }) => village.slug === "ja" ? { ...village, description: written } : village) } }));
  expect(html).toContain(written);
  // The made-up description of the other language village (none written) is not drawn: the name says it.
  const language = (await import("~/lib/village-description")).villageDescription({ language: "en", description: "" });
  expect(language).not.toBe("");
  expect(html).not.toContain(language);
});
it("puts the way to make a village on the row of the first heading", async () => {
  const html = await renderInRouter(() => routeElement(Villages, { loaderData: { member: true, invites: [], villages } }));
  const heading = html.indexOf(`>${m.villages_joined_heading()}</h2>`);
  const create = html.indexOf('href="/villages/new"');
  expect(heading).toBeGreaterThan(0);
  expect(create).toBeGreaterThan(heading);
  expect(create).toBeLessThan(html.indexOf('href="/v/joined-club"'));
});
