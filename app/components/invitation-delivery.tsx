import type { InvitationRow } from "~/lib/invitations.server";
import { m } from "~/paraglide/messages.js";

export function InvitationDelivery({ invitation }: { invitation: Pick<InvitationRow, "status" | "deliveryStatus"> }) {
  const { deliveryStatus, status } = invitation;
  if (!deliveryStatus || (deliveryStatus === "pending" && status !== "valid")) return null;
  const labels = { pending: m.invites_delivery_pending, unknown: m.invites_delivery_unknown,
    sent: m.invites_result_sent, failed: m.invites_delivery_failed };
  return <span className="block ui-meta">{labels[deliveryStatus]()}</span>;
}
