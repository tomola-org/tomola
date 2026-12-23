import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { runInNewContext } from "node:vm";
import { guestAppearanceScript, readGuestScheme, saveGuestScheme } from "~/lib/guest-appearance";
import { THEME_COLORS } from "~/lib/theme-colors";
import { eq } from "drizzle-orm";
import { profiles } from "~/lib/db/schema";
import { getSessionProfile } from "~/lib/auth/session.server";
import { pageAppearance } from "~/lib/member-appearance.server";
import { getProfile, updatePreferences } from "~/lib/profiles.server";
import { buildMemberExport } from "~/lib/exports.server";
import { action as save } from "~/routes/settings-save";
import { setupRouteHarness, type RouteHarness } from "./helpers/route-harness";

let h: RouteHarness;
beforeAll(async () => { h = await setupRouteHarness(); await h.signIn("palette_member"); });
afterAll(() => h.restore());

const send = (colorScheme: string, as = "palette_member", headers = {}) => h.outcome(() => save(h.args(h.request("/settings/save", {
  as, headers, form: { intent: "preferences", field: "colorScheme", autosave: "1", colorScheme, readLangs: ["en"], homeArea: "en" },
}))));

it("saves and clears only appearance, reuses the request profile and exports the account preference", async () => {
  const original = await getProfile(h.db, h.ids.palette_member);
  expect(original?.colorScheme).toBeNull();
  for (const value of ["dark", "light", ""]) {
    const result = await send(value);
    expect(result.status).toBe(200);
    expect(await (result.value as Response).json()).toEqual({ ok: true, value });
    expect(await getProfile(h.db, h.ids.palette_member)).toEqual({ ...original, colorScheme: value || null });
    const request = h.request("/", { as: "palette_member" });
    await getSessionProfile(request);
    const select = vi.spyOn(h.db, "select");
    try {
      expect(await pageAppearance(request)).toEqual({ guest: false, colorScheme: value || null });
      expect(select).not.toHaveBeenCalled();
    } finally { select.mockRestore(); }
    expect((await buildMemberExport(h.db, h.ids.palette_member)).profile?.color_scheme).toBe(value || null);
  }
});

it("rejects unknown values, missing values, cross-origin writes and anonymous saves without changing the account", async () => {
  expect((await send("dark")).status).toBe(200);
  const original = await getProfile(h.db, h.ids.palette_member);
  for (const value of ["system", "sepia", "DARK", " light "]) expect((await send(value)).status).toBe(400);
  for (const value of [undefined, 1, {}, ["dark"]]) {
    expect(await updatePreferences(h.db, h.ids.palette_member, { colorScheme: value })).toEqual({ ok: false, error: "invalid_color_scheme" });
  }
  expect((await send("light", "palette_member", { origin: "https://outside.example" })).status).toBe(403);
  expect((await send("light", "")).status).toBe(302);
  expect(await getProfile(h.db, h.ids.palette_member)).toEqual(original);
});

it("does not look up guest sessions or apply member appearance to unfinished accounts", async () => {
  const select = vi.spyOn(h.db, "select");
  try {
    expect(await pageAppearance(h.request("/"))).toEqual({ guest: true, colorScheme: null });
    expect(select).not.toHaveBeenCalled();
  } finally { select.mockRestore(); }
  await h.signIn("palette_unfinished", { profile: false });
  expect(await pageAppearance(h.request("/", { as: "palette_unfinished" }))).toEqual({ guest: false, colorScheme: null });
});

it("enforces the allowed appearance values in the database too", async () => {
  await expect(h.db.update(profiles).set({ colorScheme: "sepia" }).where(eq(profiles.userId, h.ids.palette_member)))
    .rejects.toThrow();
  expect((await getProfile(h.db, h.ids.palette_member))?.colorScheme).toBe("dark");
});

it("restores only a valid guest choice before hydration and clears it for device mode", () => {
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k), setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) };
  const paint = () => {
    const documentElement = { dataset: {} as Record<string, string> };
    const meta = [{ content: THEME_COLORS.light }, { content: THEME_COLORS.dark }];
    runInNewContext(guestAppearanceScript, { document: { documentElement, querySelectorAll: () => meta }, sessionStorage: storage });
    return { scheme: documentElement.dataset.colorScheme, chrome: meta.map(tag => tag.content) };
  };
  vi.stubGlobal("sessionStorage", storage);
  try {
    for (const scheme of ["dark", "light"] as const) {
      saveGuestScheme(scheme);
      expect(paint()).toEqual({ scheme, chrome: [THEME_COLORS[scheme], THEME_COLORS[scheme]] });
      expect(readGuestScheme()).toBe(scheme);
    }
    store.set([...store.keys()][0], "invalid");
    expect(paint().scheme).toBeUndefined();
    expect(readGuestScheme()).toBeNull();
    saveGuestScheme(null);
    expect(store.size).toBe(0);
    expect(paint().scheme).toBeUndefined();
    storage.getItem = () => { throw new Error("blocked"); };
    expect(paint().scheme).toBeUndefined();
    expect(readGuestScheme()).toBeNull();
  } finally { vi.unstubAllGlobals(); }
});
