import { expect, it, vi } from "vitest";
import Settings from "~/routes/settings";
import { settingsData } from "./helpers/loader-fixtures";
import { renderInRouter } from "./helpers/render-in-router";
import { routeElement } from "./helpers/route-fixtures";
import en from "../messages/en.json";

vi.mock("~/paraglide/messages.js", async () => ({ m: (await import("./helpers/messages-json")).jsonMessages() }));

for (const push of [false, true]) for (const nushi of [false, true]) {
  it(`renders matching settings contents and sections with push=${push}, nushi=${nushi}`, async () => {
    const loaderData = settingsData({
      ...(push ? { push: { publicKey: "test" } } : {}),
      nushi: nushi ? { personal: null, hide: false, citations: true } : null,
      nushiVoiceHref: "/v/personal/reader#nushi-voice",
    });
    const html = await renderInRouter(() => routeElement(Settings, { loaderData }), "/settings");
    const nav = html.match(/<nav\b[^>]*>[\s\S]*?<\/nav>/)![0];
    const ids = ["languages", "ai", ...(push ? ["push"] : []), ...(nushi ? ["nushi"] : []), "email", "profile", "login", "records", "advanced"];
    expect([...nav.matchAll(/href="#settings-([^"]+)"/g)].map(match => match[1])).toEqual(ids);
    expect(html.match(/href="\/v\/personal\/reader#nushi-voice"/g)).toHaveLength(1);
    for (const [id, enabled] of [["push", push], ["nushi", nushi]] as const) {
      for (const suffix of ["", "-heading"]) expect(html.split(`id="settings-${id}${suffix}"`).length - 1).toBe(enabled ? 1 : 0);
      expect(html.includes(`aria-labelledby="settings-${id}-heading"`)).toBe(enabled);
    }
    expect(html.includes(en.push_requires_javascript)).toBe(push);
    expect(html).not.toContain(en.push_checking);
  });
}
