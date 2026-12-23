import { createContext } from "react";
import { isColorScheme, THEME_COLORS, type ColorScheme } from "./theme-colors";

const key = "tomola.guest.appearance";
export const GuestAppearance = createContext<{ value: ColorScheme | null; change: (value: ColorScheme | null) => void } | null>(null);

// Only constants enter this nonce-protected script. Run before the page is
// painted, including on reloads where the device prefers the opposite scheme.
export const guestAppearanceScript = `try{const v=sessionStorage.getItem("${key}");if(v==="light"||v==="dark"){
document.documentElement.dataset.colorScheme=v;
for(const m of document.querySelectorAll('meta[name="theme-color"]'))m.content=v==="dark"?"${THEME_COLORS.dark}":"${THEME_COLORS.light}";
}}catch{}`;

export function readGuestScheme() {
  try {
    const value = sessionStorage.getItem(key);
    return isColorScheme(value) ? value : null;
  } catch { return null; }
}

export function saveGuestScheme(value: ColorScheme | null) {
  try {
    if (value) sessionStorage.setItem(key, value);
    else sessionStorage.removeItem(key);
  } catch { /* The current page still responds when storage is unavailable. */ }
}
