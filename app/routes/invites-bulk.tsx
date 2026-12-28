import { data, Form, useNavigation } from "react-router";
import { InvitationHistory } from "~/components/invitation-history";
import { InvitationLink } from "~/components/invitation-link";
import { InvitationNoteField } from "~/components/invitation-note-field";
import { InvitationTabs } from "~/components/invitation-tabs";
import { InvitationVillageSelect } from "~/components/invitation-village-select";
import { Button } from "~/components/ui/button";
import { Field, FieldLabel, FieldLegend, FieldSet } from "~/components/ui/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "~/components/ui/select";
import { Textarea } from "~/components/ui/textarea";
import { requireOperatorAccess, requireWriter } from "~/lib/auth/session.server";
import { enabledLangs } from "~/lib/enabled-langs.server";
import { assertSameOrigin } from "~/lib/http/csrf.server";
import { privatePageHeaders, privatePageReferrerMiddleware } from "~/lib/http/private-page.server";
import { invitationNoteText, INVITATION_NOTE_MAX } from "~/lib/invitation-note";
import { INVITATION_TTL_DAYS, listIssuedInvitations, revokeInvitation } from "~/lib/invitations.server";
import { LANG_LABELS } from "~/lib/languages";
import { mailLocale } from "~/lib/mail/magic-link.server";
import { withMarkdownRead } from "~/lib/markdown-budget.server";
import { createOperatorInvitations, INVITATION_INPUT_KIB, parseInvitationEmails, type OperatorInvitationStatus } from "~/lib/operator-invitations.server";
import { rateLimitHeaders } from "~/lib/rate-limit.server";
import { signupVillageChoices } from "~/lib/signup-village.server";
import { useClearedInvitationForm } from "~/lib/use-cleared-invitation-form";
import { m } from "~/paraglide/messages.js";
import { getLocale } from "~/paraglide/runtime.js";
import type { Route } from "./+types/invites-bulk";

export const middleware = [privatePageReferrerMiddleware];
export const headers = () => privatePageHeaders;

export function loader({ request }: Route.LoaderArgs) {
  return withMarkdownRead(async () => {
    const { db, user } = await requireOperatorAccess(request);
    return { mailLanguages: enabledLangs(), locale: getLocale(), inputKiB: INVITATION_INPUT_KIB, villages: await signupVillageChoices(db, user.id),
      ttlDays: INVITATION_TTL_DAYS, invitations: await listIssuedInvitations(db, user.id, { delivery: true }) };
  });
}

export async function action({ request }: Route.ActionArgs) {
  assertSameOrigin(request);
  const { user, db } = await requireOperatorAccess(request);
  const form = await request.formData();
  const intent = form.get("intent");
  if (intent === "revoke") {
    if (!await revokeInvitation(db, user.id, String(form.get("id") ?? ""))) throw data("Not found", { status: 404 });
    return { error: null };
  }
  await requireWriter(request);
  const reissue = intent === "reissue";
  let input;
  if (reissue) {
    if (form.get("confirm") !== "1") throw data("Bad request", { status: 400 });
    input = { reissueId: String(form.get("id") ?? "") };
  } else {
    const note = invitationNoteText(form.get("note") ?? "");
    if (note === null) return { error: "invalid_note" as const };
    const emails = parseInvitationEmails(form.getAll("email").map(String));
    if (!emails) return data({ error: "input_too_large" as const }, { status: 413 });
    if (!emails.length) return { error: "invalid_email" as const };
    const locale = mailLocale(form.get("mailLocale") ?? getLocale());
    if (!locale) return data({ error: "invalid_mail_locale" as const }, { status: 400 });
    input = { emails, villageId: String(form.get("villageId") ?? "") || null, note, sendEmail: form.get("sendEmail") === "1", locale };
  }
  const outcome = await createOperatorInvitations(db, user, input);
  if (outcome.error === "rate_limited") return data({
    error: "rate_limited" as const, eligibleCount: outcome.eligibleCount, remaining: outcome.rate.remaining,
  }, { status: 429, headers: rateLimitHeaders(outcome.rate) });
  if (outcome.error) return { error: outcome.error };
  return { error: null, reissue, results: outcome.results };
}

export function meta({}: Route.MetaArgs) {
  return [{ title: m.invites_tab_bulk() }];
}

export default function InvitesBulk({ actionData, loaderData }: Route.ComponentProps) {
  const navigation = useNavigation();
  const results = actionData && "results" in actionData ? actionData.results : undefined;
  const formRef = useClearedInvitationForm(actionData && "results" in actionData && !actionData.reissue ? actionData : null);
  return (
    <main className="space-y-4">
      <h1 className="text-2xl font-bold">{m.invites_title()}</h1>
      <InvitationTabs current="bulk" />
      <Form ref={formRef} method="post" className="space-y-2">
        <Field className="min-w-0 w-auto"><FieldLabel className="block">
          {m.invites_bulk_emails()}
          <Textarea name="email" required rows={5} className="block w-full" aria-describedby="bulk-email-help" />
        </FieldLabel></Field>
        <p id="bulk-email-help" className="ui-help text-muted-foreground">{m.invites_bulk_help({ max: loaderData.inputKiB })}</p>
        <FieldSet className="peer gap-2">
          <FieldLegend>{m.invites_bulk_delivery()}</FieldLegend>
          <div className="flex items-start gap-2">
            <input id="invite-delivery-email" type="radio" name="sendEmail" value="1" defaultChecked className="mt-1" aria-describedby="invite-delivery-email-help" />
            <div>
              <FieldLabel htmlFor="invite-delivery-email">{m.invites_bulk_send_email()}</FieldLabel>
              <p id="invite-delivery-email-help" className="ui-help text-muted-foreground">{m.invites_bulk_send_email_help()}</p>
            </div>
          </div>
          <div className="flex items-start gap-2">
            <input id="invite-delivery-link" type="radio" name="sendEmail" value="0" className="mt-1" aria-describedby="invite-delivery-link-help" />
            <div>
              <FieldLabel htmlFor="invite-delivery-link">{m.invites_bulk_link_only()}</FieldLabel>
              <p id="invite-delivery-link-help" className="ui-help text-muted-foreground">{m.invites_bulk_link_only_help()}</p>
            </div>
          </div>
        </FieldSet>
        <Field className="min-w-0 w-auto peer-has-[#invite-delivery-link:checked]:hidden"><FieldLabel className="block">{m.invites_bulk_mail_language()}
          <Select name="mailLocale" defaultValue={loaderData.locale} items={loaderData.mailLanguages.map(lang => ({ value: lang, label: LANG_LABELS[lang] }))}>
            <SelectTrigger className="w-full" aria-label={m.invites_bulk_mail_language()}><SelectValue /></SelectTrigger>
            <SelectContent>{loaderData.mailLanguages.map(lang => <SelectItem key={lang} value={lang}>{LANG_LABELS[lang]}</SelectItem>)}</SelectContent>
          </Select>
        </FieldLabel></Field>
        <InvitationVillageSelect villages={loaderData.villages} />
        <InvitationNoteField invalid={actionData?.error === "invalid_note"} />
        <p className="ui-help text-muted-foreground">{m.invites_bulk_link_rules({ days: loaderData.ttlDays })}</p>
        <Button type="submit" disabled={navigation.state !== "idle"}>{m.invites_bulk_submit()}</Button>
      </Form>
      {actionData?.error === "changed" && <p role="alert" className="text-destructive">{m.invites_delivery_changed()}</p>}
      {actionData?.error === "invalid_email" && <p className="text-destructive">{m.invites_invalid_email()}</p>}
      {actionData?.error === "invalid_note" && <p id="note-error" role="alert" className="text-destructive">{m.invites_note_invalid({ max: INVITATION_NOTE_MAX })}</p>}
      {(actionData?.error === "invalid_village" || actionData?.error === "invalid_mail_locale") && <p role="alert" className="text-destructive">{m.error_generic()}</p>}
      {actionData?.error === "rate_limited" && <p role="alert" className="text-destructive">{m.invites_bulk_remaining({ count: actionData.eligibleCount, remaining: actionData.remaining })}</p>}
      {actionData?.error === "input_too_large" && <p role="alert" className="text-destructive">{m.invites_bulk_too_many({ max: loaderData.inputKiB })}</p>}
      {results && <section aria-label={m.invites_bulk_results()} className="space-y-2">
        <h2 className="text-xl font-semibold">{m.invites_bulk_results()}</h2>
        <ul className="divide-y">{results.map(result => <li key={result.email} className="space-y-2 py-2">
          <p className="break-all">{result.email}: {invitationStatusText(result.status)}</p>
          {result.url && <InvitationLink key={result.url} url={result.url} compact={results.length > 1} />}
        </li>)}</ul>
        {results.some(result => result.url) && <p className="ui-help text-muted-foreground">{m.invites_once()}</p>}
      </section>}
      <InvitationHistory invitations={loaderData.invitations} />
    </main>
  );
}

function invitationStatusText(status: OperatorInvitationStatus): string {
  const messages = { sent: m.invites_result_sent, created: m.invites_result_created, member: m.invites_result_member,
    existing: m.invites_result_existing, ineligible: m.invites_result_ineligible, invalid: m.invites_invalid_email,
    self: m.invites_self, send_failed: m.invites_result_send_failed, unknown: m.invites_delivery_unknown, changed: m.invites_delivery_changed };
  return messages[status]();
}
