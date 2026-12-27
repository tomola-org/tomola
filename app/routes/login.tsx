import { linkedGoogle, protectedLogin } from "~/lib/auth/login-method.server";
import { withMarkdownRead } from "~/lib/markdown-budget.server";
import { Field, FieldLabel } from "~/components/ui/field";
import { Input } from "~/components/ui/input";
import { Button } from "~/components/ui/button";
import { LoginCodeForm } from "~/components/login-code-form";
import { IosStandaloneLoginNote } from "~/components/ios-standalone-login-note";
import { JoinConditions, JoinNote } from "~/components/join-note";
import { LoginRequestNotice, LOGIN_REQUEST_NOTICE_ID, loginRequestNoticeShown } from "~/components/login-request-notice";
import { assertSameOrigin } from "~/lib/http/csrf.server";
import { useEffect, useRef } from "react";
import { Form, Link, redirect, useNavigate, useNavigation, useRevalidator } from "react-router";
import { rememberedLoginEmail, prepareLoginCode } from "~/lib/auth/login-code-cookie.server";
import { pendingLoginScreen, restartLoginCode } from "~/lib/auth/login-code-state.server";
import { submitLoginCode } from "~/lib/auth/login-code-action.server";
import { loginCodeSent } from "~/lib/auth/login-code-response.server";
import { requestLoginLink } from "~/lib/auth/login-request.server";
import type { Route } from "./+types/login";
import { GuestHeader } from "~/components/guest-header";
import { PasskeyLogin } from "~/components/passkey";
import { getAuth, isOriginRejected, isRejectedInput } from "~/lib/auth/auth.server";
import { getSessionUser, loginManagementSession } from "~/lib/auth/session.server";
import { getDb } from "~/lib/db/client.server";
import { getProfile } from "~/lib/profiles.server";
import { passkey } from "~/lib/db/schema";
import { eq } from "drizzle-orm";
import { publicReading } from "~/lib/public-reading.server";
import { parseEmail } from "~/lib/email";
import { enforceIpLimit } from "~/lib/http/limits.server";
import { m } from "~/paraglide/messages.js";
import { getLocale } from "~/paraglide/runtime.js";
import { hasLogoutNotice } from "~/lib/auth/logout-notice.server";
import { safeLocalPath } from "~/lib/display-lang.server";
import { reauthenticationCancelPath } from "~/lib/auth/credential-session.server";
import { isOperatorEmail } from "~/lib/operators.server";
import { isLoginMethodReturn, isReauthentication, loginMethodPurpose } from "~/lib/reauth";
import { googleLoginConfig } from "~/lib/auth/google-config.server";
import { googleBrowserFromRequest } from "~/lib/auth/google-browser";
import { startGoogleSignIn } from "~/lib/auth/google-flow.server";
import { GoogleLogin, GoogleLoginError } from "~/components/google-login";

// Document responses must retain the code error's privacy headers too.
export function headers({ actionHeaders }: Route.HeadersArgs) {
  return actionHeaders;
}

// Login/authentication POSTs: 300 per IP per 15 minutes (AUTH_PAGE_IP_LIMIT; 429 on excess). Do not count GET page views; they write no DB rows.
// Magic-link sending has separate per-email and per-IP limits.
const reauthMessages = {
  google: m.google_reauth_for,
  mcp: m.reauth_for_mcp,
  moderation: m.reauth_for_moderation,
  operator: m.reauth_for_operator,
  passkey: m.reauth_for_passkey,
  "add-passkey": m.reauth_for_passkey,
  "remove-passkey": m.reauth_for_remove_passkey,
  "enable-passkey-only": m.reauth_for_enable_passkey_only,
  "disable-passkey-only": m.reauth_for_disable_passkey_only,
  "revoke-all": m.reauth_for_revoke_all,
  "connect-google": m.reauth_for_connect_google,
  "disconnect-google": m.reauth_for_disconnect_google,
  tokens: m.reauth_for_tokens,
  "change-email": m.reauth_for_change_email,
};

// Account and AI connection flows still identify their purpose by the return page.
function reauthPurpose(next: string): "google" | "tokens" | "mcp" | "passkey" {
  if (next.includes("#settings-google")) return "google";
  const path = next.split(/[?#]/)[0];
  if (path === "/settings/tokens") return "tokens";
  if (path.startsWith("/mcp/")) return "mcp";
  return "passkey";
}

function operatorVerification(request: Request, mode: unknown, next: string, member: { email: string } | null, purpose: string | null) {
  if (mode === "operator" && !member) throw redirect(`/login?${new URLSearchParams({ next })}`, request.method === "POST" ? 303 : 302);
  const listed = member && isOperatorEmail(member.email);
  if (mode === "operator" && !listed) throw new Response("Not found", { status: 404 });
  return mode === "operator" || (!!listed && mode === "1" && purpose !== "revoke-all" && isLoginMethodReturn(next));
}

async function loaderImplementation({ request }: Route.LoaderArgs) {
  const url = new URL(request.url);
  const next = safeLocalPath(url.searchParams.get("next"));
  const mode = url.searchParams.get("reauth");
  const reauth = isReauthentication(mode);
  const member = await getSessionUser(request);
  const db = await getDb();
  const strongOnly = operatorVerification(request, mode, next, member, url.searchParams.get("purpose"));
  const codePending = strongOnly ? null : await pendingLoginScreen(db, request);
  if (!reauth && member && (!codePending || parseEmail(codePending.email) === parseEmail(member.email))) throw redirect(next);
  // A re-verification is for a member who is logged in: the screen names them and what it is for, and puts the passkey first when they have one.
  const profile = reauth && member ? await getProfile(db, member.id) : null;
  const loginMethodChange = mode === "1" && isLoginMethodReturn(next);
  const passkeyOnly = !!profile?.passkeyOnly || (loginMethodChange && (url.searchParams.get("method") === "passkey" || !!profile && protectedLogin(profile)));
  const remaining = loginMethodChange && !passkeyOnly && url.searchParams.get("method") === "remaining";
  const googleError = url.searchParams.get("error");
  const verifying = reauth && member && (passkeyOnly || !codePending || parseEmail(codePending.email) === parseEmail(member.email)) ? {
    email: member.email,
    handle: profile?.handle ?? null,
    passkeyOnly, remaining, ...(strongOnly ? { strongOnly: true } : {}),
    purpose: mode === "1" ? (loginMethodChange ? loginMethodPurpose(url.searchParams.get("purpose")) : undefined) ?? reauthPurpose(next) : mode,
    // During an AI connection the check is for the account that is logged in; someone who wants another account can leave and return to the same request (the logout screen allows only /mcp/login).
    ...(next.startsWith("/mcp/consent?") ? { switchNext: `/mcp/login?${next.slice("/mcp/consent?".length)}` } : {}),
    hasPasskey: (await db.select({ id: passkey.id }).from(passkey).where(eq(passkey.userId, member.id)).limit(1)).length > 0,
  } : null;
  // The extra fields are present only when they apply, so an ordinary login screen carries nothing more than before.
  return {
    next, reauth, codePending: passkeyOnly ? null : codePending, loggedOut: hasLogoutNotice(request),
    ...(reauth ? { reauthMode: mode, cancelTo: reauthenticationCancelPath(next, mode) } : {}),
    ...(reauth && googleError === "google_reauth" ? { googleReauthenticationFailed: true } : {}),
    ...(googleLoginConfig() && (!reauth || (strongOnly || loginMethodChange && googleError !== "google_reauth") && !passkeyOnly && !!member && await linkedGoogle(db, member.id)) ? { google: { browser: googleBrowserFromRequest(request), error: googleError } } : {}),
    ...(verifying ? { verifying } : {}),
    ...(publicReading() ? { publicReading: true } : {}),
    ...(/^\/u\//.test(next) ? { membersOnlyTarget: true } : {}),
    ...(url.searchParams.get("account-deleted") === "1" ? { accountDeleted: true } : {}),
  };
}

export async function action({ request }: Route.ActionArgs) {
  assertSameOrigin(request);
  const form = await request.formData();
  const intent = form.get("intent");
  const remembered = intent === "login-resend" || intent === "login-code" || intent === "login-restart";
  const email = remembered ? rememberedLoginEmail(request)?.email : parseEmail(String(form.get("email") ?? ""));
  const member = await getSessionUser(request);
  const source = new URL(request.url);
  const modes = [source.searchParams.get("reauth"), form.get("reauth")];
  const mode = modes.includes("operator") ? "operator" : modes.find(isReauthentication);
  const reauth = !!mode;
  const next = safeLocalPath(String(form.get("next") ?? source.searchParams.get("next") ?? ""));
  if (operatorVerification(request, mode, next, member, source.searchParams.get("purpose")) && intent !== "google-login") throw new Response("Not found", { status: 404 });
  if (!reauth && member && (!email || email === parseEmail(member.email))) {
    throw redirect(safeLocalPath(String(form.get("next") ?? "")));
  }
  await enforceIpLimit(await getDb(), request, "auth-page");
  if (intent === "google-login") {
    if (!reauth) return startGoogleSignIn(request, next);
    const db = await getDb();
    const profile = member && await getProfile(db, member.id);
    if (!member || !profile || protectedLogin(profile) || source.searchParams.get("method") === "passkey"
      || (mode !== "operator" && !isLoginMethodReturn(next)) || !await linkedGoogle(db, member.id)) throw new Response("Not found", { status: 404 });
    const sessionId = await loginManagementSession(request);
    if (!sessionId) throw new Response("Not found", { status: 404 });
    if (mode === "operator") return startGoogleSignIn(request, next, null, { userId: member.id, sessionId, operator: true });
    const target = new URL(next, "https://return.invalid");
    const marker = target.searchParams.get("passkey");
    target.search = "";
    if (!/^#settings-(?:login(?:-methods)?|passkeys|google)$/.test(target.hash)) target.hash = "";
    if (marker === "continue" || marker === "continue-settings") target.searchParams.set("passkey", marker);
    return startGoogleSignIn(request, target.pathname + target.search + target.hash, null, {
      userId: member.id, sessionId, purpose: loginMethodPurpose(source.searchParams.get("purpose")), remaining: source.searchParams.get("method") === "remaining",
    });
  }
  if (intent === "login-restart") return restartLoginCode(request);
  if (intent === "login-code") return submitLoginCode(request, form, { reauthenticate: reauth });
  const resent = intent === "login-resend";
  if (!email) return { status: "invalid" as const };
  const auth = await getAuth();
  const pending = prepareLoginCode(request, email, resent);
  const browser = pending.browser;
  let result: Awaited<ReturnType<typeof requestLoginLink>>;
  try {
    // Passing request enables origin validation. asResponse: false makes rejection an exception instead of a Response.
    result = await requestLoginLink({
      db: await getDb(), request, email,
      send: () => auth.api.signInMagicLink({
        // metadata.locale writes the email in this screen's language (app/lib/mail/magic-link.server.ts).
        body: { email, metadata: { locale: getLocale(), browserNonce: browser.nonce, codeId: pending.id, next, reauthentication: reauth } },
        headers: request.headers,
        request,
        asResponse: false,
      }),
    });
  } catch (error) {
    // 403 origin rejection indicates a mismatch between the opened address and configuration, rather than invalid input.
    if (isOriginRejected(error)) return { status: "origin_mismatch" as const };
    if (isRejectedInput(error)) return { status: "invalid" as const };
    throw error;
  }
  // Not reachable today (no signed-in address is passed here); kept so that a later change cannot fall through to "sent".
  if (result === "already") throw redirect(next);
  // Nothing was sent, so no cookie changes: an earlier code, if any, stays as it was. The address stays in the field.
  if (result === "unregistered" || result === "later") return { status: result, email };
  const headers = new Headers({ "Cache-Control": "no-store" });
  headers.append("Set-Cookie", browser.cookie); headers.append("Set-Cookie", pending.cookie);
  headers.append("Set-Cookie", pending.emailCookie);
  return loginCodeSent(request, { status: "sent" as const }, headers);
}

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData && "verifying" in loaderData ? m.reauth_title() : loaderData?.codePending ? m.login_code_heading() : m.login_title() }];
}

export default function Login({ loaderData, actionData }: Route.ComponentProps) {
  const navigation = useNavigation();
  const previousAction = useRef(actionData);
  // A loader revalidation clears route action data. Keep its result on return,
  // but let a new submission or navigation clear the previous screen's error.
  useEffect(() => {
    if (navigation.state !== "idle") previousAction.current = undefined;
    else if (actionData !== undefined) previousAction.current = actionData;
  }, [actionData, navigation.state]);
  const screenAction = actionData ?? (navigation.state === "idle" ? previousAction.current : undefined);
  const revalidator = useRevalidator();
  const refreshing = useRef(false);
  const lastRefresh = useRef(-Infinity);
  useEffect(() => {
    let retry: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      if (document.visibilityState !== "visible" || refreshing.current || revalidator.state !== "idle") return;
      // Focus and visibility events can arrive together; keep one request per return.
      const now = performance.now();
      if (now - lastRefresh.current < 1000) {
        retry ??= setTimeout(() => { retry = undefined; refresh(); }, 1000 - (now - lastRefresh.current));
        return;
      }
      lastRefresh.current = now;
      refreshing.current = true;
      void revalidator.revalidate().finally(() => { refreshing.current = false; });
    };
    const restored = (event: PageTransitionEvent) => { if (event.persisted) refresh(); };
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    window.addEventListener("pageshow", restored);
    return () => {
      clearTimeout(retry);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("pageshow", restored);
    };
  }, [revalidator]);
  const verifying = "verifying" in loaderData ? loaderData.verifying : null;
  const reauthValue = loaderData.reauthMode;
  const hideEmail = verifying?.passkeyOnly || verifying?.strongOnly;
  const heading = verifying ? m.reauth_title() : loaderData.codePending ? m.login_code_heading() : m.login_title();
  return (
    <>
    {verifying ? <header className="mb-6 border-b pb-3"><Link to="/" className="logo"><span aria-hidden /><span>{m.site_name()}</span></Link></header> : <GuestHeader />}
    <main className="space-y-4">
      {loaderData.accountDeleted && <p role="status">{m.account_delete_complete()}</p>}
      {loaderData.loggedOut && <p role="status">{m.logged_out()}</p>}
      {!verifying && ("membersOnlyTarget" in loaderData) && !loaderData.codePending && <MembersOnlyNotice />}
      <h1 className="text-2xl font-bold">{heading}</h1>
      {verifying && <p>{reauthMessages[verifying.purpose]({ who: verifying.handle ? `@${verifying.handle}` : verifying.email })}</p>}
      {loaderData.googleReauthenticationFailed && <p role="alert" className="text-destructive">{m.google_failed()}</p>}
      {!verifying && !loaderData.codePending && <p>{m.entry_intro()}</p>}
      {verifying?.strongOnly && (!verifying.hasPasskey || verifying.remaining) && !loaderData.google && <p>{m.operator_contact_admin()}</p>}
      {!verifying?.strongOnly && verifying?.passkeyOnly && !verifying.hasPasskey && <p>{m.settings_passkeys_recovery_required()}</p>}
      {!hideEmail && <IosStandaloneLoginNote />}
      {!loaderData.codePending && screenAction?.status === "code_invalid" && <p role="alert" className="text-destructive">{m.login_code_invalid()}</p>}
      {loaderData.codePending ? <>
        <LoginRequestNotice status={screenAction?.status} />
        <p className="break-words">{m.login_sent({ email: loaderData.codePending.email })}</p>
        <LoginCodeForm key={loaderData.codePending.revision} state={loaderData.codePending} resentNotice={screenAction?.status !== "later"} invalid={screenAction?.status === "code_invalid"} limited={screenAction && "limited" in screenAction ? screenAction.limited : undefined} hiddenFields={{ next: loaderData.next, ...(loaderData.reauth ? { reauth: reauthValue } : {}) }} />
        {screenAction?.status === "origin_mismatch" && <p role="alert" className="text-destructive">{m.auth_origin_mismatch()}</p>}
      </> : <>
      {verifying?.hasPasskey && !verifying.remaining && <PasskeyLogin next={loaderData.next} or={hideEmail && !loaderData.google ? undefined : "after"} failureMessage={hideEmail ? m.signing_failed() : undefined} />}
      {loaderData.google && <>{hideEmail ? loaderData.google.error && !loaderData.googleReauthenticationFailed && <p role="alert">{m.google_failed()}</p> : <GoogleLoginError error={loaderData.google.error} mayLackAccount={!verifying} />}<GoogleLogin browser={loaderData.google.browser} next={loaderData.next} reauth={reauthValue === "operator" ? reauthValue : loaderData.reauth} /></>}
      {!hideEmail && <Form method="post" className="space-y-2">
          <input type="hidden" name="next" value={loaderData.next} />
          {loaderData.reauth && <input type="hidden" name="reauth" value={reauthValue} />}
          <Field className="min-w-0 w-auto"><FieldLabel className="block">
            {m.login_email()}
            <Input aria-invalid={screenAction?.status === "invalid" || screenAction?.status === "unregistered" || undefined} aria-describedby={screenAction?.status === "invalid" ? "login-email-error" : loginRequestNoticeShown(screenAction?.status) ? LOGIN_REQUEST_NOTICE_ID : undefined} name="email" type="email" autoComplete={verifying ? "email" : "username webauthn"} required {...(verifying ? { readOnly: true, defaultValue: verifying.email } : screenAction && "email" in screenAction ? { defaultValue: screenAction.email } : {})} className="block w-full" />
          </FieldLabel></Field>
          {screenAction?.status === "invalid" && <p id="login-email-error" role="alert" className="text-destructive">{m.login_invalid_email()}</p>}
          {screenAction?.status === "origin_mismatch" && <p role="alert" className="text-destructive">{m.auth_origin_mismatch()}</p>}
          <LoginRequestNotice status={screenAction?.status} />
          <Button type="submit">
            {verifying ? m.reauth_submit() : m.login_submit()}
          </Button>
        </Form>}
      {!verifying && <>
        <PasskeyLogin next={loaderData.next} or="before" conditional />
        <div className="ui-help text-muted-foreground space-y-1">
          <p>{m.login_invitation_short()}</p>
          <p>{("publicReading" in loaderData) && <>{m.login_reading_note()} </>}<JoinNote /></p>
          <JoinConditions />
        </div>
      </>}
      </>}
      {verifying?.switchNext && <Form method="post" action="/logout" className="ui-help text-muted-foreground"><input type="hidden" name="next" value={verifying.switchNext} /><p>{m.mcp_switch_account({ who: verifying.handle ? `@${verifying.handle}` : verifying.email })} <Button type="submit" variant="link" className="h-auto p-0 align-baseline">{m.mcp_switch_account_button()}</Button></p></Form>}
      {loaderData.cancelTo && <p><Link to={loaderData.cancelTo} className="underline ui-help">{m.reauth_cancel()}</Link></p>}
    </main>
    </>
  );
}

// Said when a link to a member's page sent a visitor here: the page is not broken, it is for members.
function MembersOnlyNotice() {
  const navigate = useNavigate();
  return <p role="note" className="ui-help text-muted-foreground">
    {m.login_members_only()}{" "}
    <Link to="/" className="underline" onClick={event => { if (window.history.length > 1) { event.preventDefault(); void navigate(-1); } }}>{m.login_members_only_back()}</Link>
  </p>;
}

// Native POSTs revalidate loaders inside the original write middleware.
export function loader(...args: Parameters<typeof loaderImplementation>) {
  return withMarkdownRead(() => loaderImplementation(...args));
}
