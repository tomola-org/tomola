import { Form, useNavigation } from "react-router";
import { InvitationDelivery } from "~/components/invitation-delivery";
import { LocalTime } from "~/components/local-time";
import { Button } from "~/components/ui/button";
import type { IssuedInvitation } from "~/lib/invitations.server";
import { m } from "~/paraglide/messages.js";

// Delivery status, and with it the reissue control, is present only when the page loads it.
export function InvitationHistory({ invitations }: { invitations: IssuedInvitation[] }) {
  const navigation = useNavigation();
  // The list has a heading only when there is something in it; an empty list says nothing.
  if (!invitations.length) return null;
  return <section className="space-y-2">
    <h2 className="text-xl font-semibold">{m.invites_history()}</h2>
    <ul className="divide-y">{invitations.map(invitation => <li key={invitation.id} className="flex flex-wrap items-center gap-3 py-2">
      <span>{invitation.email ?? m.invites_recipient_removed()}</span>
      <span className="ui-meta text-muted-foreground"><LocalTime iso={invitation.createdAt} /></span>
      <span>{invitation.status === "valid" ? m.admin_invitations_status_valid() : invitation.status === "used" ? m.admin_invitations_status_used() : invitation.status === "revoked" ? m.invites_revoked() : m.admin_invitations_status_expired()}</span>
      <InvitationDelivery invitation={invitation} />
      {invitation.status === "valid" && invitation.deliveryStatus === "pending" &&
        <Form method="post" className="flex flex-wrap items-center gap-2">
          <input type="hidden" name="intent" value="reissue" />
          <input type="hidden" name="id" value={invitation.id} />
          <label><input type="checkbox" required name="confirm" value="1" /> {m.invites_reissue_confirm()}</label>
          <Button type="submit" disabled={navigation.state !== "idle"}>{m.invites_reissue()}</Button>
        </Form>}
      {invitation.status === "valid" && <span className="ui-meta text-muted-foreground">{m.invites_until()} <LocalTime iso={invitation.expiresAt} /></span>}
      {invitation.status === "valid" && <Form method="post"><input type="hidden" name="intent" value="revoke" /><input type="hidden" name="id" value={invitation.id} /><Button type="submit" variant="outline">{m.invites_revoke()}</Button></Form>}
    </li>)}</ul>
  </section>;
}
