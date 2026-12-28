import { InvitationHistory } from "~/components/invitation-history";
import { InvitationLink } from "~/components/invitation-link";
import { InvitationNoteField } from "~/components/invitation-note-field";
import { InvitationTabs } from "~/components/invitation-tabs";
import { InvitationVillageSelect } from "~/components/invitation-village-select";
import { withMarkdownRead } from "~/lib/markdown-budget.server";
import { Field, FieldLabel } from "~/components/ui/field";
import { Input } from "~/components/ui/input";
import { Button } from "~/components/ui/button";
import { data, Form, redirect } from "react-router";
import type { Route } from "./+types/invites-new";
import { getRequestOperator, requireMember, requireOperatorAccess, requireWriter } from "~/lib/auth/session.server";
import { parseEmail } from "~/lib/email";
import { INVITATION_TTL_DAYS, listIssuedInvitations, normalizeEmail, revokeInvitation } from "~/lib/invitations.server";
import { assertSameOrigin } from "~/lib/http/csrf.server";
import { privatePageHeaders, privatePageReferrerMiddleware } from "~/lib/http/private-page.server";
import { hitMemberLimit, rateLimitHeaders } from "~/lib/rate-limit.server";
import { inviteUrl } from "~/lib/site-url";
import { m } from "~/paraglide/messages.js";
import { createSignupInvitation, signupVillageChoices } from "~/lib/signup-village.server";
import { invitationNoteText, INVITATION_NOTE_MAX } from "~/lib/invitation-note";
import { canCreateInvitations } from "~/lib/invitation-permissions.server";
import { isOperatorEmail } from "~/lib/operators.server";
import { useClearedInvitationForm } from "~/lib/use-cleared-invitation-form";

export const middleware = [privatePageReferrerMiddleware];
export const headers = () => privatePageHeaders;

async function loaderImplementation({ request }: Route.LoaderArgs) {
  const { db, user } = await requireMember(request);
  if (!canCreateInvitations(await getRequestOperator(request))) await requireOperatorAccess(request);
  // This page is the same before and after an operator verifies; only the other tabs ask for it.
  return { operatorTabs: isOperatorEmail(user.email), villages: await signupVillageChoices(db, user.id),
    ttlDays: INVITATION_TTL_DAYS, invitations: await listIssuedInvitations(db, user.id) };
}

export async function action({ request }: Route.ActionArgs) {
  assertSameOrigin(request);
  const { user, db } = await requireMember(request);
  const form = await request.formData();
  const intent = form.get("intent");
  if (intent === "create-shared" || intent === "revoke-shared") {
    await requireOperatorAccess(request);
    return redirect("/invites/shared", { status: 303, headers: headers() });
  }
  // Several recipients, email from tomola and reissues belong to /invites/bulk. Refuse them here
  // instead of quietly making one link, for example from a page that was opened before an update.
  const emailValues = form.getAll("email").map(String);
  if (intent === "reissue" || form.has("sendEmail") || form.has("mailLocale")
    || emailValues.length > 1 || emailValues.some(value => value.split(/[\s,;]+/u).filter(Boolean).length > 1)) {
    return data({ url: null, error: "invalid_request" as const }, { status: 400 });
  }
  if (!canCreateInvitations(await getRequestOperator(request))) await requireOperatorAccess(request);
  if (intent === "revoke") {
    if (!await revokeInvitation(db, user.id, String(form.get("id") ?? ""))) throw data("Not found", { status: 404 });
    return { url: null, error: null };
  }
  await requireWriter(request);
  const email = parseEmail(emailValues[0] ?? "");
  if (!email) return { url: null, error: "invalid_email" as const };
  if (email === normalizeEmail(user.email)) return { url: null, error: "self_invitation" as const };
  const note = invitationNoteText(form.get("note") ?? "");
  if (note === null) return { url: null, error: "invalid_note" as const };
  // Limit invitation creation to 20 per member per day because invitations can send login email to arbitrary recipients. Excess returns 429 and a UI message.
  const rate = await hitMemberLimit(db, "invitation", user.id);
  if (!rate.allowed) return data({ url: null, error: "rate_limited" as const }, { status: 429, headers: rateLimitHeaders(rate) });
  const created = await createSignupInvitation(db, user.id, email, String(form.get("villageId") ?? "") || null, note);
  if (!created) return { url: null, error: "invalid_village" as const };
  const { token } = created;
  // Use the same base as scripts/create-invite.ts (BETTER_AUTH_URL via app/lib/site-url.ts), not the request origin.
  return { url: inviteUrl(token), error: null };
}

export function meta({}: Route.MetaArgs) {
  return [{ title: m.invites_title() }];
}

export default function InvitesNew({ actionData, loaderData }: Route.ComponentProps) {
  const formRef = useClearedInvitationForm(actionData?.url ? actionData : null);
  return (
    <main className="space-y-4">
      <h1 className="text-2xl font-bold">{m.invites_title()}</h1>
      {loaderData.operatorTabs && <InvitationTabs current="one" />}
      <Form ref={formRef} method="post" className="space-y-2">
        <Field className="min-w-0 w-auto"><FieldLabel className="block">
          {m.invites_email()}
          <Input name="email" type="email" required className="block w-full" />
        </FieldLabel></Field>
        <InvitationVillageSelect villages={loaderData.villages} />
        <InvitationNoteField invalid={actionData?.error === "invalid_note"} />
        <p className="ui-help text-muted-foreground">{m.invites_help({ days: loaderData.ttlDays })}</p>
        <Button type="submit">{m.invites_submit()}</Button>
      </Form>
      {actionData?.error === "invalid_email" && <p className="text-destructive">{m.invites_invalid_email()}</p>}
      {actionData?.error === "invalid_note" && <p id="note-error" role="alert" className="text-destructive">{m.invites_note_invalid({ max: INVITATION_NOTE_MAX })}</p>}
      {actionData?.error === "self_invitation" && <p role="alert" className="text-destructive">{m.invites_self()}</p>}
      {(actionData?.error === "invalid_village" || actionData?.error === "invalid_request") && <p role="alert" className="text-destructive">{m.error_generic()}</p>}
      {actionData?.error === "rate_limited" && <p className="text-destructive">{m.invites_rate_limited()}</p>}
      {actionData?.url && <InvitationLink key={actionData.url} url={actionData.url} />}
      {actionData?.url && <p className="ui-help text-muted-foreground">{m.invites_once()}</p>}
      <InvitationHistory invitations={loaderData.invitations} />
    </main>
  );
}

// Native POSTs revalidate loaders inside the original write middleware.
export function loader(...args: Parameters<typeof loaderImplementation>) {
  return withMarkdownRead(() => loaderImplementation(...args));
}
