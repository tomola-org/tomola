import { expect, it } from "vitest";
import { autosaveFields, snapshotOf, unpack } from "../app/lib/draft-fields";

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

it("reads older field arrays and never pins an automatic destination", () => {
  const fields = unpack('[["lang","en"],["asksStance","1"],["village","example"],["villageExplicit","0"],["aiMaterial","private"]]');
  expect(Object.fromEntries(unpack(snapshotOf(fields)))).toEqual({ lang: "en", asksStance: "1", village: "", villageExplicit: "0" });
  fields.set("villageExplicit", "1");
  expect(unpack(snapshotOf(fields)).get("village")).toBe("example");
});
