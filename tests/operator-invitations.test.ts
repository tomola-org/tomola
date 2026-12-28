import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { and, eq, isNull, sql } from "drizzle-orm";
import { invitations, jobs, profiles, rateLimits, suspendedEmailHashes, villages } from "~/lib/db/schema";
import { createInvitation, findValidInvitationByToken, hashInvitationToken, markInvitationUsed } from "~/lib/invitations.server";
import { parseInvitationEmails } from "~/lib/operator-invitations.server";
import { hitMemberLimit } from "~/lib/rate-limit.server";
import { createMailer, type Mailer } from "~/lib/mail/mail.server";
import { createDevTransport, createMemoryMailbox } from "~/lib/mail/transports.server";
import { suspendedEmailHash } from "~/lib/suspended-email.server";
import { DELETED_MEMBER_EMAIL } from "~/lib/deleted-member";
import { operatorConfig } from "~/lib/operator-config.server";
import InvitesBulk, { action, loader } from "~/routes/invites-bulk";
import InvitesNew, { action as memberAction, loader as memberLoader } from "~/routes/invites-new";
import { m } from "~/paraglide/messages.js";
import { setupRouteHarness, type RouteHarness } from "./helpers/route-harness";
import { renderInRouter } from "./helpers/render-in-router";
import { expectModerationReauthentication, expectOperatorPageReauthentication, withStaleSession } from "./helpers/reauth";
import { createVillage } from "~/lib/village-management.server";
import { routeElement } from "./helpers/route-fixtures";

vi.mock("~/paraglide/messages.js", async () => ({ m: (await import("./helpers/messages-json")).jsonMessages() }));
let h: RouteHarness;
const box = createMemoryMailbox();
const globalMail = globalThis as { __tomolaMailer?: Mailer };
let savedMailer: Mailer | undefined;
beforeAll(async () => {
  h = await setupRouteHarness();
  for (const name of ["bulk_operator", "bulk_member", "bulk_registered"]) await h.signIn(name, { passkey: name === "bulk_operator" || name === "bulk_member" });
  savedMailer = globalMail.__tomolaMailer;
});
beforeEach(async () => {
  vi.stubEnv("OPERATOR_EMAILS", "bulk_operator@example.com");
  vi.stubEnv("OPERATOR_ONLY_INVITATIONS", "");
  vi.stubEnv("ENABLED_LANGS", "en,ja");
  box.clear();
  globalMail.__tomolaMailer = createMailer(box.transport, "tomola <no-reply@example.org>");
  await h.db.delete(invitations).where(and(eq(invitations.createdBy, h.ids.bulk_operator), isNull(invitations.usedAt)));
  await h.db.delete(rateLimits).where(eq(rateLimits.key, `member:invitation:${h.ids.bulk_operator}`));
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
afterAll(() => { h.restore(); globalMail.__tomolaMailer = savedMailer; });
const post = (form: Record<string, string | string[]>, as = "bulk_operator") => action(h.args(h.request("/invites/bulk", { as, form })));
const postMember = (form: Record<string, string | string[]>, as: string) => memberAction(h.args(h.request("/invites/new", { as, form })));
const pending = () => h.db.select().from(invitations).where(and(eq(invitations.createdBy, h.ids.bulk_operator), isNull(invitations.usedAt)));
const allowance = async () => (await h.db.select().from(rateLimits).where(eq(rateLimits.key, `member:invitation:${h.ids.bulk_operator}`)))[0]?.count ?? 0;

it.each(["/invites/new?lang=en", "/invites/new.data?lang=en&_routes=routes%2Finvites-new"])("shows a listed operator the same page before and after verification on %s", async path => {
  await createInvitation(h.db, { createdBy: h.ids.bulk_operator, email: "history@example.com", deliveryLocale: "en" });
  const load = (as: string) => memberLoader(h.args(h.request(path, { as })));
  const verified = await load("bulk_operator");
  expect(verified).toMatchObject({ operatorTabs: true, invitations: [{ email: "history@example.com", deliveryStatus: null }] });
  await withStaleSession(h, "bulk_operator", async () => {
    expect(await load("bulk_operator")).toEqual(verified);
    expect(await postMember({ email: "stale_operator@example.com" }, "bulk_operator")).toMatchObject({ error: null, url: expect.stringContaining("/invite/") });
  });
  expect(box.sent).toEqual([]);
  expect(await load("bulk_member")).toMatchObject({ operatorTabs: false });
});

it.each(["/invites/bulk?lang=en", "/invites/bulk.data?lang=en&_routes=routes%2Finvites-bulk"])("opens the bulk page only to a verified operator on %s", async path => {
  const open = (as: string) => h.outcome(() => loader(h.args(h.request(path, { as }))));
  expect(await open("bulk_operator")).toMatchObject({ status: 200 });
  await withStaleSession(h, "bulk_operator", async () => {
    expectOperatorPageReauthentication(await open("bulk_operator"), "/invites/bulk?lang=en");
  });
  expect(await open("bulk_member")).toMatchObject({ status: 404 });
});

it("keeps the issuer's live interrupted sends reachable beyond the history limit", async () => {
  const createdAt = new Date(Date.now() - 11 * 86400_000);
  const expiresAt = new Date(Date.now() + 3 * 86400_000);
  const invitation = (id: string) => ({ id, tokenHash: hashInvitationToken(id), email: `${id}@example.com`,
    createdBy: h.ids.bulk_operator, createdAt, expiresAt });
  await h.db.insert(invitations).values([
    { ...invitation("queued"), deliveryStatus: "pending", deliveryLocale: "en" },
    { ...invitation("uncertain"), deliveryStatus: "unknown" },
    { ...invitation("revoked"), deliveryStatus: "pending", revokedAt: new Date() },
    { ...invitation("expired"), deliveryStatus: "unknown", expiresAt: new Date(0) },
    { ...invitation("another"), deliveryStatus: "pending", createdBy: h.ids.bulk_member },
    ...Array.from({ length: 200 }, (_, i) => ({ ...invitation(`recent_${i}`), createdAt: new Date() })),
  ]);
  const result = await loader(h.args(h.request("/invites/bulk", { as: "bulk_operator" })));
  const ids = result.invitations.map(row => row.id);
  expect(ids).toHaveLength(202);
  expect(ids).toContain("queued");
  expect(ids).toContain("uncertain");
  expect(ids).toContain("recent_0");
  for (const id of ["another", "expired", "revoked"]) expect(ids).not.toContain(id);
});

it("requires a recent sign-in before sending a batch of operator invitations", async () => {
  const form = { email: "reauth_invite_a@example.com\nreauth_invite_b@example.com", sendEmail: "1", mailLocale: "en" };
  await withStaleSession(h, "bulk_operator", async () => {
    expectModerationReauthentication(await h.outcome(() => post(form)), "/invites/bulk", "operator");
    expect(await pending()).toEqual([]);
    expect(await allowance()).toBe(0);
    expect(box.sent).toEqual([]);
  });
  expect(await post(form)).toMatchObject({ error: null, results: [{ status: "sent" }, { status: "sent" }] });
  expect(box.sent).toHaveLength(2);
});

it("lets a suspended operator revoke an invitation but not create or reissue one", async () => {
  const invitation = await createInvitation(h.db, { createdBy: h.ids.bulk_operator, email: "suspended_issuer@example.com", deliveryLocale: "en" });
  const suspend = (until: Date | null) => h.db.update(profiles).set({ suspendedUntil: until }).where(eq(profiles.userId, h.ids.bulk_operator));
  await suspend(new Date(Date.now() + 86_400_000));
  try {
    const forms: Record<string, string>[] = [{ email: "suspended_new@example.com", sendEmail: "1", mailLocale: "en" }, { intent: "reissue", id: invitation.id, confirm: "1" }];
    for (const form of forms) expect(await h.outcome(() => post(form))).toMatchObject({ status: 302, location: "/suspended" });
    expect(await pending()).toMatchObject([{ id: invitation.id, revokedAt: null }]);
    expect(box.sent).toEqual([]);
    expect(await post({ intent: "revoke", id: invitation.id })).toEqual({ error: null });
    expect(await pending()).toMatchObject([{ id: invitation.id, revokedAt: expect.any(Date) }]);
  } finally { await suspend(null); }
});

it("splits whitespace, commas and semicolons, normalizes case, and deduplicates", () => {
  expect(parseInvitationEmails([" A@EXAMPLE.COM\n b@example.com, a@example.com;\tc@example.com ", "B@example.com"]))
    .toEqual(["a@example.com", "b@example.com", "c@example.com"]);
});

it("applies the daily allowance only to new invitations in a longer list", async () => {
  const existing = "already_invited@example.com";
  await createInvitation(h.db, { email: existing, createdBy: h.ids.bulk_operator });
  const fresh = Array.from({ length: 20 }, (_, i) => `new_${i}@example.com`);
  const email = ["bulk_registered@example.com", existing, ...fresh].join("\n");
  expect(await post({ email, sendEmail: "1", mailLocale: "en" })).toMatchObject({ error: null });
  expect(box.sent.map(mail => mail.to)).toEqual(fresh);
  expect(await allowance()).toBe(20);
  expect(await post({ email, sendEmail: "1", mailLocale: "en" })).toMatchObject({ error: null });
  expect(box.sent).toHaveLength(20);
});

it("bounds the pasted bytes across fields before removing duplicates", async () => {
  const field = "a@example.com " + "　".repeat(1400);
  expect(await post({ email: [field, field], sendEmail: "1", mailLocale: "en" }))
    .toMatchObject({ data: { error: "input_too_large" }, init: { status: 413 } });
  expect(await allowance()).toBe(0);
  expect(box.sent).toEqual([]);
});

it("reports all available slots without partly issuing an oversized batch", async () => {
  expect(await post({ email: Array.from({ length: 21 }, (_, i) => `batch_${i}@example.com`).join("\n"), sendEmail: "1", mailLocale: "en" }))
    .toMatchObject({ data: { error: "rate_limited", eligibleCount: 21, remaining: 20 }, init: { status: 429 } });
  expect(await pending()).toEqual([]);
  expect(await allowance()).toBe(0);
  expect(box.sent).toEqual([]);
});

it("reports non-creatable addresses individually without consuming their allowance", async () => {
  await createInvitation(h.db, { email: "bulk_already_invited@example.com", createdBy: h.ids.bulk_operator });
  await h.db.insert(suspendedEmailHashes).values({ hash: suspendedEmailHash("bulk_held@example.com"), expiresAt: new Date(Date.now() + 86400000) });
  const email = ["bulk_registered@example.com", "bulk_already_invited@example.com", DELETED_MEMBER_EMAIL, "bulk_held@example.com", "broken", "bulk_operator@example.com"].join("\n");
  const out = await post({ email });
  expect(out).toMatchObject({ error: null, results: [
    { status: "member" }, { status: "existing" }, { status: "ineligible" }, { status: "ineligible" }, { status: "invalid" }, { status: "self" },
  ] });
  expect(await pending()).toHaveLength(1);
  expect(await allowance()).toBe(0);
  expect(box.sent).toEqual([]);
});

it("charges only created unique invitations and returns links without sending mail", async () => {
  const out = await post({ email: "bulk_links_a@example.com;BULK_LINKS_A@example.com\nbulk_registered@example.com\nbroken\nbulk_links_b@example.com" });
  expect(out).toMatchObject({ error: null, results: [
    { email: "bulk_links_a@example.com", status: "created", url: expect.stringContaining("/invite/") },
    { status: "member" }, { status: "invalid" }, { email: "bulk_links_b@example.com", status: "created", url: expect.stringContaining("/invite/") },
  ] });
  expect((await pending()).map(row => row.deliveryStatus)).toEqual([null, null]);
  expect(await allowance()).toBe(2);
  expect(box.sent).toEqual([]);
});

it("rejects an over-budget batch atomically and reports the unchanged remaining allowance", async () => {
  for (let i = 0; i < 19; i++) await hitMemberLimit(h.db, "invitation", h.ids.bulk_operator);
  const email = "budget_a@example.com\nbulk_registered@example.com\nBUDGET_A@example.com\nbudget_b@example.com";
  const out = await post({ email, sendEmail: "1", mailLocale: "en" });
  expect(out).toMatchObject({ data: { error: "rate_limited", eligibleCount: 2, remaining: 1 }, init: { status: 429 } });
  if (!("data" in out)) throw new Error("Expected an invitation error");
  const loaderData = await loader(h.args(h.request("/invites/bulk", { as: "bulk_operator" })));
  const html = await renderInRouter(() => routeElement(InvitesBulk, { loaderData, actionData: out.data }), "/invites/bulk");
  expect(html).toContain(m.invites_bulk_remaining({ count: 2, remaining: 1 }));
  expect(await pending()).toEqual([]);
  expect(await allowance()).toBe(19);
  expect(box.sent).toEqual([]);
  expect(await post({ email: "budget_a@example.com\nbulk_registered@example.com" })).toMatchObject({ error: null });
  expect(await allowance()).toBe(20);
});

it.each(["en", "ja"] as const)("sends one plaintext invitation per recipient in %s with usable recipient-bound tokens", async locale => {
  vi.stubEnv("TOMOLA_SITE_STAGE", "test");
  await h.db.update(profiles).set({ displayName: "招待者", displayNameLatin: "Inviter", homeArea: "ja" }).where(eq(profiles.userId, h.ids.bulk_operator));
  const emails = [`bulk_mail_${locale}_a@example.com`, `bulk_mail_${locale}_b@example.com`];
  expect(await post({ email: emails.join("\n"), sendEmail: "1", mailLocale: locale, note: "原文の一言" }))
    .toMatchObject({ error: null, results: emails.map(email => ({ email, status: "sent" })) });
  expect(box.sent.map(mail => mail.to)).toEqual(emails);
  expect(await allowance()).toBe(2);
  for (const mail of box.sent) {
    expect(mail.subject).toContain(locale === "ja" ? "招待者" : "Inviter");
    expect(mail.subject.startsWith(m.mail_test_prefix({}, { locale }))).toBe(true);
    expect(mail.text).toContain("@bulk_operator");
    expect(mail.text).toContain(m.mail_signup_invitation_about({}, { locale }));
    expect(mail.text).toContain("原文の一言");
    expect(mail.text).toContain(operatorConfig().contactEmail);
    expect(mail.text).not.toContain("bulk_operator@example.com");
    expect(mail.text).toContain("14");
    expect(mail.html).toBeUndefined();
    const token = /\/invite\/([A-Za-z0-9_-]+)/.exec(mail.text)![1];
    const invitation = (await findValidInvitationByToken(h.db, token))!;
    expect(invitation.email).toBe(mail.to);
    expect(invitation.tokenHash).toBe(hashInvitationToken(token));
    expect(await markInvitationUsed(h.db, "wrong_address@example.com", { invitationId: invitation.id })).toBe(0);
    expect(await markInvitationUsed(h.db, mail.to, { invitationId: invitation.id })).toBe(1);
    expect(await findValidInvitationByToken(h.db, token)).toBeNull();
  }
  expect(await h.db.select().from(jobs).where(eq(jobs.kind, "translate_invitation_note"))).toEqual([]);
});

it.each(["en", "ja"] as const)("uses the handle once in the subject and introduction when display names are absent in %s", async locale => {
  await h.db.update(profiles).set({ displayName: null, displayNameLatin: null }).where(eq(profiles.userId, h.ids.bulk_operator));
  await post({ email: `bulk_unnamed_${locale}@example.com`, sendEmail: "1", mailLocale: locale });
  const mail = box.sent[0];
  const intro = mail.text.split("\n\n")[0];
  for (const text of [mail.subject, intro]) {
    expect(text.match(/@bulk_operator/g)).toHaveLength(1);
    expect(text).not.toMatch(/[()（）]/u);
  }
  expect(intro).toBe(m.mail_signup_invitation_intro_handle({ handle: "bulk_operator" }, { locale }));
  expect(mail.subject).toBe(m.mail_signup_invitation_subject({ name: "@bulk_operator" }, { locale }));
});

it("omits absent note and village sections and includes a selected signup village", async () => {
  await post({ email: "bulk_optional@example.com", sendEmail: "1", mailLocale: "en" });
  expect(box.sent[0].text).not.toContain(m.mail_signup_invitation_note({ name: "", note: "" }, { locale: "en" }));
  expect(box.sent[0].text).not.toContain(m.mail_signup_invitation_village({ village: "" }, { locale: "en" }));
  vi.stubEnv("VILLAGES", "1");
  const made = await createVillage(h.db, h.ids.bulk_operator, { slug: "bulk-mail-village", kind: "invite_public", name: "Mail village", description: "" });
  if (!made.ok) throw new Error(made.error);
  const [village] = await h.db.select().from(villages).where(eq(villages.slug, made.slug));
  await post({ email: "bulk_village_a@example.com\nbulk_village_b@example.com", sendEmail: "1", mailLocale: "en", villageId: village.id });
  for (const mail of box.sent.slice(1)) expect(mail.text).toContain(m.mail_signup_invitation_village({ village: "Mail village" }, { locale: "en" }));
  expect((await pending()).filter(row => row.villageId === village.id)).toHaveLength(2);
});

it("rolls back creation and allowance for an invalid village", async () => {
  expect(await post({ email: "bad_village_a@example.com\nbad_village_b@example.com", villageId: "missing" })).toMatchObject({ error: "invalid_village" });
  expect(await pending()).toEqual([]);
  expect(await allowance()).toBe(0);
});

it.each([
  { metadata: "code", kind: "EAUTH", rejected: true },
  { metadata: "rejection", kind: "EMESSAGE", rejected: true },
  { metadata: "name", kind: "TypeError" },
  { metadata: "unsafe", kind: "Error" },
  { metadata: "primitive", kind: "Error" },
])("revokes only definite failures and logs only the safe kind with $metadata metadata", async ({ metadata, kind, rejected }) => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const secrets: string[] = [];
  const transport = { kind: "memory" as const, async send(mail: Parameters<typeof box.transport.send>[0]) {
    if (mail.to === "bulk_failed@example.com") {
      const url = /https?:\/\/\S+\/invite\/([A-Za-z0-9_-]+)/.exec(mail.text)!;
      secrets.push(mail.to, mail.subject, mail.text, url[0], url[1], "Private delivery note", "Provider included");
      const message = `Provider included ${mail.to}\n${mail.subject}\n${mail.text}`;
      if (metadata === "primitive") throw message;
      const error = new TypeError(message);
      if (metadata === "code") throw Object.assign(error, { code: "EAUTH" });
      if (metadata === "rejection") throw Object.assign(error, { code: "EMESSAGE", responseCode: 550 });
      if (metadata === "unsafe") throw Object.assign(error, { name: message, code: url[1] });
      throw error;
    }
    await box.transport.send(mail);
  } };
  globalMail.__tomolaMailer = createMailer(transport, "tomola <no-reply@example.org>");
  expect(await post({ email: "bulk_failed@example.com\nbulk_success@example.com", sendEmail: "1", mailLocale: "ja", note: "Private delivery note" }))
    .toMatchObject({ error: null, results: [{ status: rejected ? "send_failed" : "unknown" }, { status: "sent" }] });
  expect((await pending()).find(row => row.email === "bulk_failed@example.com")).toMatchObject(rejected
    ? { revokedAt: expect.any(Date), deliveryStatus: "failed" } : { revokedAt: null, deliveryStatus: "unknown" });
  expect(box.sent).toHaveLength(1);
  expect(await allowance()).toBe(2);
  expect(log.mock.calls).toEqual([[`[invitations] Email delivery ${rejected ? "failed" : "unknown"}: ${kind}`]]);
  const output = log.mock.calls.flat().join("\n");
  expect(output).not.toMatch(/[\r\n]/u);
  for (const secret of secrets) expect(output).not.toContain(secret);
});

it.each(["ETIMEDOUT", "ECONNRESET", "ECONNECTION"])("keeps the original link active after acceptance followed by %s", async code => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const transport = { kind: "memory" as const, async send(mail: Parameters<typeof box.transport.send>[0]) {
    await box.transport.send(mail);
    throw Object.assign(new Error(mail.text), { code });
  } };
  globalMail.__tomolaMailer = createMailer(transport, "tomola <no-reply@example.org>");
  const form = { email: "ambiguous@example.com", sendEmail: "1", mailLocale: "en" };
  expect(await post(form)).toMatchObject({ results: [{ status: "unknown" }] });
  const token = /\/invite\/([A-Za-z0-9_-]+)/.exec(box.sent[0].text)![1];
  const original = await findValidInvitationByToken(h.db, token);
  expect(original).toMatchObject({ deliveryStatus: "unknown", revokedAt: null });
  expect(await post({ intent: "reissue", confirm: "1", id: original!.id })).toMatchObject({ error: "changed" });
  expect(await post(form)).toMatchObject({ results: [{ status: "existing" }] });
  expect(box.sent).toHaveLength(1);
  expect(await allowance()).toBe(1);
  expect(log.mock.calls).toEqual([[`[invitations] Email delivery unknown: ${code}`]]);
});

it("redacts invitation content in the development transport", async () => {
  const lines: string[] = [];
  globalMail.__tomolaMailer = createMailer(createDevTransport(line => lines.push(line)), "tomola <noreply@localhost>");
  await post({ email: "bulk_dev@example.com", sendEmail: "1", mailLocale: "en", note: "Private note" });
  expect(lines).toHaveLength(1);
  for (const text of ["/invite/", "Private note", "bulk_dev@example.com"]) expect(lines[0]).not.toContain(text);
});

it.each(["1", ""])("refuses bulk requests outside the operator page when restriction is %s", async setting => {
  vi.stubEnv("OPERATOR_ONLY_INVITATIONS", setting);
  const forms: Array<Record<string, string | string[]>> = [{ email: "forged_a@example.com\nforged_b@example.com" },
    { email: "forged_a@example.com;FORGED_A@example.com" }, { email: "forged_a@example.com", sendEmail: "1" },
    { email: "forged_a@example.com", sendEmail: "0" }, { email: ["forged_a@example.com", "forged_b@example.com"] }, { email: "forged_a@example.com", mailLocale: "ja" },
    { intent: "reissue", id: "forged", confirm: "1" }];
  for (const form of forms) {
    for (const as of ["bulk_member", "bulk_operator"]) expect(await h.outcome(() => postMember(form, as))).toMatchObject({ status: 400 });
    expect(await h.outcome(() => post(form, "bulk_member"))).toMatchObject({ status: 404 });
  }
  expect(await h.db.select().from(invitations).where(eq(invitations.email, "forged_a@example.com"))).toEqual([]);
  expect(await h.db.select().from(rateLimits).where(eq(rateLimits.key, `member:invitation:${h.ids.bulk_member}`))).toEqual([]);
  expect(await allowance()).toBe(0);
  expect(box.sent).toEqual([]);
});

it.each(["bulk_member", "bulk_operator"])("makes one manual link without sending email for %s", async as => {
  expect(await postMember({ email: `${as}_manual@example.com` }, as)).toMatchObject({ error: null, url: expect.stringContaining("/invite/") });
  expect(box.sent).toEqual([]);
});

it("offers only enabled mail languages on the bulk page, rejects a disabled choice, and gives members and operators the same single form", async () => {
  expect(await post({ email: "bulk_disabled@example.com", sendEmail: "1", mailLocale: "fr" })).toMatchObject({ init: { status: 400 } });
  expect(await pending()).toEqual([]);
  const bulkData = await loader(h.args(h.request("/invites/bulk", { as: "bulk_operator" })));
  expect(bulkData.mailLanguages).toEqual(["ja", "en"]);
  const bulk = await renderInRouter(() => routeElement(InvitesBulk, { loaderData: bulkData }), "/invites/bulk");
  expect(bulk).toContain('name="sendEmail"');
  expect(bulk).toMatch(/<textarea[^>]*name="email"/);
  for (const as of ["bulk_operator", "bulk_member"]) {
    const loaderData = await memberLoader(h.args(h.request("/invites/new", { as })));
    const html = await renderInRouter(() => routeElement(InvitesNew, { loaderData }), "/invites/new");
    expect(html).not.toContain('name="sendEmail"');
    expect(html).toMatch(/<input[^>]*name="email"/);
    for (const href of ["/invites/bulk", "/invites/shared"]) expect(html.includes(`href="${href}"`)).toBe(as === "bulk_operator");
  }
});

it.each([1, 2])("shows message sharing only for a single result with a link, given %i results", async count => {
  const loaderData = await loader(h.args(h.request("/invites/bulk", { as: "bulk_operator" })));
  const actionData = await post({ email: Array.from({ length: count }, (_, i) => `bulk_manual_${i}@example.com`).join("\n"), sendEmail: "0" });
  if (actionData instanceof Response) throw new Error(`Unexpected redirect: ${actionData.status}`);
  const html = await renderInRouter(() => routeElement(InvitesBulk, { loaderData, actionData: "data" in actionData ? actionData.data : actionData }), "/invites/bulk");
  expect(html.includes('id="invitation-message"')).toBe(count === 1);
  expect(html.includes(m.invites_copy_message())).toBe(count === 1);
  expect(box.sent).toEqual([]);
});

it("recovers the unsent tail after a lost receipt without resending the uncertain email", async () => {
  // The transport has accepted the second message when the server loses its DB write.
  const emails = ["delivered@example.com", "uncertain@example.com", "waiting@example.com"];
  await h.db.execute(sql`create function stop_receipt() returns trigger language plpgsql as $$
    begin raise exception 'simulated lost receipt'; end $$`);
  try {
    await h.db.execute(sql`create trigger stop_receipt before update on invitations for each row
      when (new.email = 'uncertain@example.com' and new.delivery_status = 'sent') execute function stop_receipt()`);
    await expect(post({ email: emails.join("\n"), sendEmail: "1", mailLocale: "ja", note: "Original note" })).rejects.toThrow();
  } finally {
    await h.db.execute(sql`drop trigger if exists stop_receipt on invitations`);
    await h.db.execute(sql`drop function stop_receipt()`);
  }
  expect(box.sent.map(mail => mail.to)).toEqual(emails.slice(0, 2));
  const history = await loader(h.args(h.request("/invites/bulk", { as: "bulk_operator" })));
  const rows = emails.map(email => history.invitations.find(row => row.email === email)!);
  expect(rows.map(row => row.deliveryStatus)).toEqual(["sent", "unknown", "pending"]);
  for (const row of rows) expect(row.status).toBe("valid");
  const form = { intent: "reissue", id: rows[2].id, confirm: "1" };
  for (const row of rows.slice(0, 2)) expect(await post({ ...form, id: row.id })).toMatchObject({ error: "changed" });
  expect(await post({ email: emails.join("\n"), sendEmail: "1", mailLocale: "en" }))
    .toMatchObject({ results: emails.map(() => ({ status: "existing" })) });
  expect(await allowance()).toBe(3);
  expect(await post({ ...form, email: "other@example.com", note: "Tampered", mailLocale: "en" }))
    .toMatchObject({ error: null, results: [{ email: emails[2], status: "sent" }] });
  expect(box.sent.map(mail => mail.to)).toEqual(emails);
  expect(box.sent[2].text).toContain("Original note");
  expect(box.sent[2].text).toContain(m.mail_signup_invitation_about({}, { locale: "ja" }));
  const reissued = (await pending()).filter(row => row.email === emails[2]);
  expect(reissued.find(row => row.id === form.id)?.revokedAt).toBeInstanceOf(Date);
  expect(reissued.filter(row => !row.revokedAt)).toMatchObject([{ deliveryStatus: "sent", deliveryLocale: null }]);
  expect(await post(form)).toMatchObject({ error: "changed" });
  expect(await allowance()).toBe(4);
  expect(box.sent).toHaveLength(3);
});

it("requires confirmation, fresh operator authority, ownership and available allowance for reissue", async () => {
  const invitation = await createInvitation(h.db, { createdBy: h.ids.bulk_operator, email: "awaiting@example.com", deliveryLocale: "en" });
  const form = { intent: "reissue", id: invitation.id, confirm: "1" };
  expect(await h.outcome(() => post({ ...form, confirm: "" }))).toMatchObject({ status: 400 });
  expect(await h.outcome(() => post(form, "bulk_member"))).toMatchObject({ status: 404 });
  vi.stubEnv("OPERATOR_EMAILS", "bulk_operator@example.com,bulk_member@example.com");
  expect(await post(form, "bulk_member")).toMatchObject({ error: "changed" });
  await withStaleSession(h, "bulk_operator", async () => {
    expectModerationReauthentication(await h.outcome(() => post(form)), "/invites/bulk", "operator");
    expect(await pending()).toMatchObject([{ id: invitation.id, revokedAt: null, deliveryStatus: "pending" }]);
    expect(box.sent).toEqual([]);
  });
  expect(await allowance()).toBe(0);
  for (let i = 0; i < 20; i++) await hitMemberLimit(h.db, "invitation", h.ids.bulk_operator);
  expect(await post(form)).toMatchObject({ data: { error: "rate_limited", eligibleCount: 1, remaining: 0 }, init: { status: 429 } });
  expect(await findValidInvitationByToken(h.db, invitation.token)).toMatchObject({ deliveryStatus: "pending" });
  expect(box.sent).toHaveLength(0);
});

it("does not send the original when its pending row is replaced during an earlier send", async () => {
  const emails = ["during_first@example.com", "during_second@example.com"];
  let replacement;
  const transport = { kind: "memory" as const, async send(mail: Parameters<typeof box.transport.send>[0]) {
    if (mail.to === emails[0]) {
      const rows = await pending();
      const original = rows.find(row => row.email === emails[1])!;
      replacement = await post({ intent: "reissue", confirm: "1", id: original.id });
    }
    await box.transport.send(mail);
  } };
  globalMail.__tomolaMailer = createMailer(transport, "tomola <no-reply@example.org>");
  expect(await post({ email: emails.join("\n"), sendEmail: "1", mailLocale: "en" }))
    .toMatchObject({ results: [{ status: "sent" }, { status: "changed" }] });
  expect(replacement).toMatchObject({ results: [{ status: "sent" }] });
  expect(box.sent.map(mail => mail.to).sort()).toEqual(emails);
});

it("allows a fresh invitation after expiry or revocation", async () => {
  const email = "previous@example.com";
  await createInvitation(h.db, { createdBy: h.ids.bulk_operator, email, ttlDays: -1 });
  expect(await post({ email })).toMatchObject({ results: [{ status: "created" }] });
  const valid = (await pending()).find(row => row.expiresAt > new Date())!;
  await post({ intent: "revoke", id: valid.id });
  expect(await post({ email })).toMatchObject({ results: [{ status: "created" }] });
});
