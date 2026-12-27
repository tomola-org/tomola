import { expect, it } from "vitest";
import { applyDraftOptions, autosaveFields, snapshotOf, unpack } from "../app/lib/draft-fields";

it("separates the editor's revision from the current route's response target", () => {
  const values = new FormData();
  for (const [name, value] of Object.entries({
    body: "A reply", lang: "ja", stanceTag: "neither", responseTo: "12", editVersion: "original",
    aiMaterial: "only for publication", signingView: "must stay in form", version: "7",
  })) values.set(name, value);
  const stored = snapshotOf(values);
  expect(stored).not.toContain("only for publication");
  expect(Object.fromEntries(unpack(stored))).toEqual({ body: "A reply", lang: "ja", stanceTag: "neither", editVersion: "original" });
  expect(Object.fromEntries(autosaveFields(values))).toEqual({ body: "A reply", lang: "ja", stanceTag: "neither", responseTo: "12" });
});

it("detects a change to the introduction checkbox before autosave loads", () => {
  const values = new FormData();
  values.set("lang", "en");
  values.set("intro", "1");
  const checked = snapshotOf(values);
  const form = unpack(checked);
  form.delete("intro");
  const unchecked = snapshotOf(form);
  expect(checked).not.toBe(unchecked);
  expect(autosaveFields(unpack(checked)).get("intro")).toBe("1");
  applyDraftOptions(form, { lang: "en", asksStance: false, asIntroduction: true });
  expect(snapshotOf(form)).toBe(checked);
  applyDraftOptions(form, { lang: "en", asksStance: false, asIntroduction: false });
  expect(snapshotOf(form)).toBe(unchecked);
});

it("reads older field arrays and never pins an automatic destination", () => {
  const fields = unpack('[["lang","en"],["asksStance","1"],["village","example"],["villageExplicit","0"],["aiMaterial","private"]]');
  expect(Object.fromEntries(unpack(snapshotOf(fields)))).toEqual({ lang: "en", asksStance: "1", village: "", villageExplicit: "0" });
  fields.set("villageExplicit", "1");
  expect(unpack(snapshotOf(fields)).get("village")).toBe("example");
});
