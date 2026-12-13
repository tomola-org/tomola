import { data, Form, Link, redirect } from "react-router";
import type { Route } from "./+types/settings-email";
import { Button } from "~/components/ui/button";
import { Field, FieldLabel } from "~/components/ui/field";
import { Input } from "~/components/ui/input";
import { cancelEmailChange, confirmEmailChange, pendingEmailAddress, sendEmailChange } from "~/lib/auth/change-email.server";
import { loginReauthentication } from "~/lib/auth/login-reauthentication.server";
import { loginManagementSession, requireMember } from "~/lib/auth/session.server";
import { formString } from "~/lib/entry-form.server";
import { assertSameOrigin } from "~/lib/http/csrf.server";
import { privatePageHeaders, privatePageReferrerMiddleware } from "~/lib/http/private-page.server";
import { isOperatorEmail } from "~/lib/operators.server";
import { loginMethodReauthenticationPath } from "~/lib/reauth";
import { SigningError } from "~/lib/signing.server";
import { m } from "~/paraglide/messages.js";

export const middleware = [privatePageReferrerMiddleware];
export const headers = () => privatePageHeaders;
export const meta = () => [{ title: m.email_change_heading() }];

const settings = "/settings#settings-login";
const emailSettings = "/settings/email";
const reauthenticate = (protectedLogin: boolean) => redirect(loginMethodReauthenticationPath(emailSettings, "change-email", protectedLogin ? "passkey" : undefined), { status: 303, headers: privatePageHeaders });

export async function loader({ request }: Route.LoaderArgs) {
  const { db, user, profile } = await requireMember(request);
  const sessionId = await loginManagementSession(request);
  const blocked: "operator" | "suspended" | null = isOperatorEmail(user.email) ? "operator" : profile.suspendedUntil && profile.suspendedUntil > new Date() ? "suspended" : null;
  if (blocked) return data({ current: user.email, pending: null, blocked }, { headers: privatePageHeaders });
  if (!await loginReauthentication(db, user.id, sessionId)) throw reauthenticate(profile.passkeyOnly);
  return data({ current: user.email, pending: await pendingEmailAddress(db, { userId: user.id, sessionId }, user.email), blocked }, { headers: privatePageHeaders });
}

export async function action({ request }: Route.ActionArgs) {
  assertSameOrigin(request);
  const { db, user, profile } = await requireMember(request);
  const session = { userId: user.id, sessionId: await loginManagementSession(request) };
  const form = await request.formData();
  const intent = formString(form, "intent");
  if (!["send", "resend", "confirm", "different"].includes(intent)) throw data("Invalid action", { status: 400, headers: privatePageHeaders });
  try {
    if (intent === "different") {
      await cancelEmailChange(db, session);
      throw redirect(emailSettings, { status: 303, headers: privatePageHeaders });
    }
    const result = intent === "confirm"
      ? await confirmEmailChange(db, { ...session, code: formString(form, "code"), push: { id: form.get("push-id"), secret: form.get("push-secret") } })
      : await sendEmailChange(db, { ...session, email: formString(form, "email"), resend: intent === "resend" });
    if (result.kind === "ok") throw redirect(intent === "confirm" ? "/settings?saved=email-address#settings-login" : emailSettings, { status: 303, headers: privatePageHeaders });
    return data({ error: result.kind }, { status: result.kind === "limited" ? 429 : 400, headers: privatePageHeaders });
  } catch (error) {
    if (error instanceof SigningError && error.code === "SESSION_NOT_FRESH") throw reauthenticate(profile.passkeyOnly);
    throw error;
  }
}

const errors = {
  operator: m.email_change_operator,
  suspended: m.email_change_suspended,
  invalid: m.login_invalid_email,
  same: m.email_change_same,
  taken: m.email_change_taken,
  unavailable: m.email_change_unavailable,
  expired: m.email_change_expired,
  wrong: m.login_code_invalid,
  limited: m.email_change_limited,
  send_failed: m.login_try_later,
};

export default function SettingsEmail({ loaderData, actionData }: Route.ComponentProps) {
  const { pending, blocked, current } = loaderData;
  const error = actionData?.error;
  const addressInvalid = error === "invalid" || error === "same" || error === "taken" || error === "unavailable";
  const codeInvalid = error === "wrong" || error === "expired";
  const errorId = "email-change-error";
  return <main className="mx-auto max-w-lg space-y-6">
    <Link to={settings} className="link-ui">{m.settings_title()}</Link>
    <h1 className="text-2xl font-bold">{m.email_change_heading()}</h1>
    <dl>
      <dt>{m.email_change_current()}</dt>
      <dd className="break-all font-semibold">{current}</dd>
    </dl>
    {blocked ? <p>{errors[blocked]()}</p> : error && <p id={errorId} role="alert" className="text-destructive">{errors[error]()}</p>}
    {!blocked && (pending ? <>
      <p className="break-words">{m.email_change_pending({ email: pending })}</p>
      <p>{m.email_change_effects()}</p>
      <Form method="post" className="space-y-4">
        <input type="hidden" name="intent" value="confirm" />
        <Field>
          <FieldLabel htmlFor="email-change-code">{m.login_code_label()}</FieldLabel>
          <Input id="email-change-code" name="code" inputMode="numeric" autoComplete="one-time-code" required maxLength={12}
            aria-invalid={codeInvalid || undefined} aria-describedby={codeInvalid ? errorId : undefined} />
        </Field>
        <Button type="submit">{m.email_change_submit()}</Button>
      </Form>
      <Form method="post" className="flex flex-wrap gap-2">
        <Button name="intent" value="resend" type="submit" variant="outline">{m.email_change_resend()}</Button>
        <Button name="intent" value="different" type="submit" variant="outline">{m.email_change_different()}</Button>
      </Form>
    </> : <Form method="post" className="space-y-4">
      <input type="hidden" name="intent" value="send" />
      <Field>
        <FieldLabel htmlFor="email-change-address">{m.email_change_new()}</FieldLabel>
        <Input id="email-change-address" name="email" type="email" autoComplete="email" required
          aria-invalid={addressInvalid || undefined} aria-describedby={addressInvalid ? errorId : undefined} />
      </Field>
      <Button type="submit">{m.email_change_send()}</Button>
    </Form>)}
  </main>;
}
