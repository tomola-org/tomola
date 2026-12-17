import type { Page } from "@playwright/test";
import { pendingDraftPrefix, type LocalDraft } from "../../app/lib/local-draft";

// Single-editor scenarios can leave the page before inspecting its recovery copy.
export async function readDeviceDraft(page: Page, key: string): Promise<LocalDraft | null> {
  return page.evaluate(({ key, prefix }) => {
    const slots = Object.keys(localStorage).filter(name => name === key || name.startsWith(prefix));
    if (slots.length > 1) throw new Error("Expected at most one recovery copy");
    return slots.length ? JSON.parse(localStorage.getItem(slots[0])!) : null;
  }, { key, prefix: pendingDraftPrefix(key) });
}
