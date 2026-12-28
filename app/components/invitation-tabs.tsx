import { Link } from "react-router";
import { m } from "~/paraglide/messages.js";

// Listed operators always see the same three places. Opening the last two asks for a recent verification.
export function InvitationTabs({ current }: { current: "one" | "bulk" | "shared" }) {
  const tabs = [
    { id: "one", to: "/invites/new", label: m.invites_tab_one() },
    { id: "bulk", to: "/invites/bulk", label: m.invites_tab_bulk() },
    { id: "shared", to: "/invites/shared", label: m.shared_invites_title() },
  ];
  return <nav aria-label={m.invites_title()} className="flex flex-wrap items-center gap-x-4 gap-y-1 ui-help">
    {tabs.map(tab => <Link key={tab.id} to={tab.to} aria-current={current === tab.id ? "page" : undefined} className="choice">{tab.label}</Link>)}
  </nav>;
}
