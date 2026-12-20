import { m } from "~/paraglide/messages.js";
import { NushiPendingText } from "./nushi-pending-text";

export function NushiPending() {
  return <NushiPendingText label={m.nushi_pending()} />;
}
