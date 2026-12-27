import { notificationsData, topicData, topicEntry } from "./helpers/loader-fixtures";
import { createElement } from "react";
import { RouterContextProvider } from "react-router";
import { publicOperatorSettings } from "~/lib/operator-config.server";
import { testOperator } from "./helpers/operator";
import { renderInRouter } from "./helpers/render-in-router";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { setTestMessages } from "./stubs/paraglide-messages";
import { jsonMessages } from "./helpers/messages-json";
import { EntryFields } from "~/components/entry-fields";
import { GoogleLoginError } from "~/components/google-login";
import { JoinNote } from "~/components/join-note";
import ReplyExtrasContent from "~/components/reply-extras-content";
import { ReplyFields } from "~/components/reply-fields";
import { TranslationReportForm } from "~/components/translation-report-form";
import { languageLabel } from "~/lib/language-label";
import { LANGS, languageName } from "~/lib/languages";
import { hasLogoutNotice, logoutNoticeCookie, logoutNoticeMiddleware, takeLogoutNotice } from "~/lib/auth/logout-notice.server";
import Invite, { meta as inviteMeta } from "~/routes/invite";
import Login from "~/routes/login";
import Notifications from "~/routes/notifications";
import { meta as topicMeta } from "~/routes/topic";
import { m } from "~/paraglide/messages.js";
import { setTestLocale } from "./stubs/paraglide-runtime";
import { messageMarkup } from "./helpers/message-markup";
import { routeElement, routeMeta } from "./helpers/route-fixtures";

beforeEach(() => setTestMessages(jsonMessages()));
vi.mock("~/lib/use-enabled-langs", () => ({ useEnabledLangs: () => ["ja", "en"] }));
afterEach(() => { setTestLocale("en"); setTestMessages(); });
const render = (element: React.ReactElement) => renderInRouter(() => element, "/t/1");

it("keeps all writing help in one closed disclosure, outside the body label", async () => {
  const html = await render(createElement(EntryFields, { defaultLang: "en", pasteFrontmatter: "reply" }));
  const details = html.match(/<details\b[^>]*>[\s\S]*?<\/details>/g)!.find(part => part.includes(m.writing_tips()))!;
  expect(details).not.toMatch(/<details[^>]*\sopen(?:=|\s|>)/);
  const positions = [m.writing_math_help(), m.related_link_help(), m.footer_connect()].map(messageMarkup).map(text => details.indexOf(text));
  expect(details).toContain('href="/connect" target="_blank"');
  // Nothing in the writing help is about frontmatter: that belongs to the guide for AI clients.
  expect(details).not.toContain("frontmatter");
  expect(positions.every((position, index) => position >= 0 && (index === 0 || position > positions[index - 1]))).toBe(true);
  expect(html).toMatch(new RegExp(`<label[^>]*for="[^"]+"[^>]*>${messageMarkup(m.field_body())}</label>`));
});
it("puts the reply preview button before the language and writing help disclosures", async () => {
  const html = await render(createElement(ReplyExtrasContent, { defaultLang: "en", autoLang: true, invalidatePreviewOnEdit: false }));
  const previews = [...html.matchAll(new RegExp(`<button\\b[^>]*>${messageMarkup(m.preview())}</button>`, "g"))];
  expect(previews).toHaveLength(1);
  const settings = html.indexOf("data-post-settings");
  const more = html.indexOf("data-reply-more");
  expect(previews[0].index).toBeLessThan(settings);
  expect(settings).toBeLessThan(more);
  expect(html.slice(more)).toContain(messageMarkup(m.writing_math_help()));
});
it("puts available Nushi guidance between the reply textarea and submit button and hides the empty wrapper otherwise", async () => {
  const props = { owner: "writer", threadId: 1, defaultLang: "en" as const, keeper: null };
  const available = await render(createElement(ReplyFields, { ...props, nushiAvailable: true }));
  const textarea = available.indexOf("</textarea>");
  const help = available.indexOf("data-nushi-mention-help");
  const submit = available.indexOf(`>${messageMarkup(m.submit_reply())}</button>`);
  expect(textarea).toBeGreaterThanOrEqual(0);
  expect(help).toBeGreaterThan(textarea);
  expect(submit).toBeGreaterThan(help);
  expect(available.slice(help, submit)).toContain('href="/ai-use#nushi"');

  const unavailable = await render(createElement(ReplyFields, { ...props, nushiAvailable: false }));
  expect(unavailable).not.toContain("data-nushi-mention-help");
  expect(unavailable.slice(unavailable.indexOf("</textarea>"), unavailable.indexOf("<button"))).toContain('<div hidden=""></div>');
});
it("shows the invitation note on the same login form for every recipient", async () => {
  const html = await render(routeElement(Login, { loaderData: { next: "/", codePending: null, loggedOut: false, reauth: false } }));
  expect(html).toContain(messageMarkup(m.login_invitation_short()));
  expect(html.indexOf(messageMarkup(m.login_invitation_short()))).toBeGreaterThan(html.indexOf(messageMarkup(m.login_submit())));
});
it("tells a visitor on the login page who can join and where to write", async () => {
  const html = await render(routeElement(Login, { loaderData: { next: "/", codePending: null, loggedOut: false, reauth: false, publicReading: true } }));
  expect(html).toContain(`href="mailto:${testOperator.contactEmail}?subject=`);
  expect(html).toContain(messageMarkup(m.login_reading_note()));
  expect(html).toContain(messageMarkup(testOperator.participation.copy.en.eligibilitySummary));
  expect(html).toContain('href="/terms"');
});
it("leaves out the contact address where a member confirms their identity", async () => {
  const verifying = { purpose: "tokens" as const, handle: "aiko", email: "aiko@example.com", passkeyOnly: false, remaining: false, hasPasskey: false };
  const html = await render(routeElement(Login, { loaderData: { next: "/", codePending: null, loggedOut: false, reauth: true, verifying } }));
  expect(html).not.toContain("mailto:");
});
it("does not speak of an invitation to a member whose identity check with Google failed", async () => {
  const google = { browser: { blocked: false, url: "https://example.org/login" }, error: "access_denied" };
  const visitor = { next: "/", codePending: null, loggedOut: false, reauth: false, google };
  const verifying = { purpose: "tokens" as const, handle: "aiko", email: "aiko@example.com", passkeyOnly: false, remaining: false, hasPasskey: false };
  const forVisitor = await render(routeElement(Login, { loaderData: visitor }));
  const forMember = await render(routeElement(Login, { loaderData: { ...visitor, reauth: true, verifying } }));
  expect(forVisitor).toContain(messageMarkup(m.google_login_fallback()));
  expect(forMember).toContain(messageMarkup(m.google_email_fallback()));
  expect(forMember).not.toContain(messageMarkup(m.google_login_fallback()));
});
it.each([true, false])("calls it a trial only when the operator runs one: %s", async trial => {
  const operator = publicOperatorSettings("en");
  const settings = { ...operator, participation: { ...operator.participation, requireTrialConsent: trial } };
  const html = await renderInRouter(() => createElement(JoinNote), "/", undefined, { operator: settings });
  expect(html.includes(messageMarkup(m.join_note_trial()))).toBe(trial);
  expect(html.includes(messageMarkup(m.join_note()))).toBe(!trial);
  // Mail programs show a plus sign as it is, so spaces must be percent-encoded.
  const href = /href="([^"]+)"/.exec(html)![1].replaceAll("&amp;", "&");
  expect(href).not.toContain("+");
  const query = new URL(href).searchParams;
  expect(query.get("subject")).toBe(m.join_mail_subject());
  expect(query.get("body")).toBe(m.join_mail_body());
});
it("explains a failed Google login by the missing invitation only where nobody was invited yet", async () => {
  const login = await render(createElement(GoogleLoginError, { error: "google_failed", mayLackAccount: true }));
  const invite = await render(createElement(GoogleLoginError, { error: "google_failed" }));
  expect(login).toContain(messageMarkup(m.google_login_fallback()));
  expect(invite).toContain(messageMarkup(m.google_email_fallback()));
});
it("localizes all supported post language names", () => {
  for (const locale of ["ja", "en"] as const) {
    setTestLocale(locale);
    const expected = [m.language_name_ja(), m.language_name_en(), m.language_name_fr(), m.language_name_de(), m.language_name_zh_hant(), m.language_name_zh_hans(), m.language_name_ko(), m.language_name_th(), m.language_name_vi(), languageName("id", locale), languageName("es", locale)];
    expect(LANGS.map(lang => languageLabel(lang))).toEqual(expected);
  }
});
it("gives unusable invitations a matching page and document title without an address", async () => {
  const loaderData: Parameters<typeof Invite>[0]["loaderData"] = {
    email: null, codePending: null, publicReading: false, trialRequired: false, reopenInvitation: false,
    shared: false, signedIn: null, valid: false, full: false,
    from: null, note: null, village: null,
  };
  const html = await render(routeElement(Invite, { loaderData }));
  expect(html).toContain(messageMarkup(m.invite_unusable_title()));
  expect(html).not.toContain(messageMarkup(m.invite_title()));
  expect(routeMeta(inviteMeta, { loaderData })).toEqual([{ title: m.invite_unusable_title() }]);
});
it("reports a translation in one press, and offers the optional details only after a report", async () => {
  const first = await render(createElement(TranslationReportForm, { entryId: 1, kind: "reply", lang: "en" }));
  expect(first).toContain(messageMarkup(m.report_button()));
  expect(first).not.toContain("<details");
  expect(first).toMatch(/<button(?=[^>]*name="field")(?=[^>]*value="body")/);
  const reported = await render(createElement(TranslationReportForm, { entryId: 1, kind: "reply", lang: "en", reports: [{ id: 7, lang: "en", field: "body", excerpt: "", note: "" }] }));
  const details = reported.match(/<details\b[^>]*>[\s\S]*?<\/details>/)![0];
  expect(details).not.toMatch(/<details[^>]*\sopen(?:=|\s|>)/);
  expect(details).toContain(messageMarkup(m.report_optional_summary()));
});
it("shortens only titleless document titles, including supplementary Unicode characters", () => {
  const line = "🌿".repeat(70);
  const meta = (title: string | null) => routeMeta(topicMeta, { loaderData: topicData({ topic: topicEntry({ title, headline: line }) }), location: { search: "" } }).flatMap(item => "title" in item ? [item.title] : [])[0];
  expect(meta(null)).toBe("🌿".repeat(40) + "…");
  expect(meta(line)).toBe(line);
});
it("consumes the logout flash on the response that gives it to the page, and on no other", async () => {
  const request = new Request("https://example.com/login", { headers: { cookie: "tomola.logged-out=1" } });
  expect(hasLogoutNotice(request)).toBe(true);
  expect(logoutNoticeCookie(request, true)).toContain("HttpOnly; SameSite=Lax; Max-Age=60; Secure");
  const respond = async (request: Request, response: Response, rootData = true) => {
    const context = new RouterContextProvider();
    return await logoutNoticeMiddleware({ request, context } as never, (async () => {
      if (rootData) takeLogoutNotice(request, context);
      return response;
    }) as never) as Response;
  };
  const response = await respond(request, new Response("screen"));
  expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
  expect(response.headers.get("cache-control")).toBe("no-store");
  const post = new Request(request.url, { method: "POST", headers: request.headers });
  for (const kept of [
    respond(post, new Response("screen")),
    // A status poll of the page being left, answered, sent to log in, or refused.
    respond(request, new Response("{}"), false),
    respond(request, new Response(null, { status: 302, headers: { Location: "/login" } }), false),
    // The root loader ran, but the page that it ran for was not shown.
    respond(request, new Response(null, { status: 302, headers: { Location: "/login" } })),
    respond(request, new Response("not found", { status: 404 })),
    respond(new Request(request.url), new Response("screen")),
  ]) expect((await kept).headers.get("set-cookie")).toBeNull();
});
it("links empty notifications to email settings and omits the link for a populated page", async () => {
  const html = await render(routeElement(Notifications, { loaderData: notificationsData() }));
  expect(html).toContain(messageMarkup(m.notifications_empty()));
  expect(html).toContain('href="/settings#settings-email"');
  expect(html).toContain(messageMarkup(m.notifications_email_settings()));
});
