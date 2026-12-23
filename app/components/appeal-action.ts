import type { APPEALABLE_ACTIONS, AppealStatus } from "~/lib/moderation";
import { m } from "~/paraglide/messages.js";

// Describe the appealed action with the same wording for the member and the reviewer (the appeal and review screens).
export function appealActionText(action: (typeof APPEALABLE_ACTIONS)[number], until: string | null): string {
  switch (action) {
    case "clear_village_icon": return m.log_village_icon_removed();
    case "clear_avatar": return m.log_avatar_removed();
    case "clear_display_name": return m.notification_display_name_removed();
    case "hide_chat": return m.notification_moderation_hide_chat();
    case "suspend":
      return m.appeal_action_suspend({ until: until ?? "" });
    case "delete":
      return m.appeal_action_delete();
    case "exclude_reactions":
      return m.appeal_action_exclude();
    case "fix_village":
      return m.notification_moderation_fix_village();
    case "end_village":
      return m.notification_moderation_end_village();
    case "fix_entry":
      return m.appeal_action_fix();
    default:
      return m.appeal_action_hide();
  }
}

export function appealStatusText(status: AppealStatus | null, reversed: boolean | null): string {
  switch (status) {
    case null: return m.appeal_status_none();
    case "open": return m.appeal_status_open();
    case "upheld": return m.appeal_status_upheld();
    case "overturned": return reversed === false ? m.appeal_status_overturned_nochange() : m.appeal_status_overturned();
  }
}
