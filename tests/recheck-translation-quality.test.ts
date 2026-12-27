import { asc, eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { entries, jobs, translations, translationRevisions } from "~/lib/db/schema";
import { loadEntryDisplays } from "~/lib/entry-display.server";
import { createTopic, editEntry } from "~/lib/entries.server";
import { RENDER_VERSION } from "~/lib/markdown.server";
import { runTranslationQualityRecheck } from "../scripts/recheck-translation-quality";
import { captureCli } from "./helpers/cli";
import { addMember, createTestDb } from "./helpers/db";

it("previews and repairs only matching current machine translations, restoring the reading view", async () => {
  const db = await createTestDb();
  await addMember(db, "u1", "hana");
  const title = String.raw`値 $x_{\text{平均}}$`;
  const body = String.raw`測定値は $3.4\times10^{-7}$ です。`;
  const topic = await createTopic(db, "u1", { lang: "ja", title, body });
  const edited = await createTopic(db, "u1", { lang: "ja", title, body });
  if (!topic.ok || !edited.ok) throw new Error("Test topics could not be created");
  const [current] = await db.select().from(entries).where(eq(entries.id, topic.id));
  const [old] = await db.select().from(entries).where(eq(entries.id, edited.id));
  const french = String.raw`La mesure vaut $3,4\times10^{-7}$.`;
  const flagged = ["quality_mismatch"];
  const input = { entryId: current.id, sourceHash: current.sourceHash, field: "body", kind: "primary", engine: "gemini", flags: flagged };
  const [restored, titleRow, corrupted, wrongLocale, otherFlag, secondary, human, changed, late] = await db.insert(translations).values([
    { ...input, lang: "fr", text: french, flags: [...flagged, "structure_mismatch"], html: "<p>Old cache</p>", htmlVersion: 1, cardHtml: "<p>Old card</p>" },
    { ...input, lang: "fr", field: "title", text: String.raw`Valeur $x_{\text{moyenne}}$` },
    { ...input, lang: "de", text: String.raw`Der Messwert ist $3,5\times10^{-7}$.` },
    { ...input, lang: "en", text: String.raw`The value is $3,4\times10^{-7}$.` },
    { ...input, lang: "vi", text: "Giá trị là $3,4\\times10^{-7}$. https://example.com/", flags: [...flagged, "link_mismatch"] },
    { ...input, lang: "fr", text: french, kind: "secondary" },
    { ...input, lang: "ko", text: french, kind: "human" },
    { ...input, lang: "th", text: "ค่าคือ $3.4\\times10^{-7}$", sourceHash: "older" },
    { ...input, entryId: old.id, sourceHash: old.sourceHash, lang: "fr", text: french },
  ]).returning();
  const view = () => loadEntryDisplays(db, [{ id: current.id, kind: "topic", sourceHash: current.sourceHash, lang: "ja" }], { readLangs: ["fr"], displayLang: "fr" });
  const list = () => db.select().from(translations).orderBy(asc(translations.id));
  const run = (args: string[]) => captureCli(output => runTranslationQualityRecheck(args, async () => db, output));
  const before = await list();
  expect((await view()).get(current.id)?.translation).toBeNull();
  expect(await run([])).toEqual({ status: 0, stdout: JSON.stringify({ count: 5, ids: [restored.id, titleRow.id, otherFlag.id, secondary.id, late.id] }) + "\n", stderr: "" });
  expect(await list()).toEqual(before);

  // Change the source after preview. The previously listed translation must be skipped.
  expect(await editEntry(db, "u1", old.id, { lang: "ja", title, body: body.replace("3.4", "4.4") })).toMatchObject({ ok: true, changed: true });
  const editedBefore = (await list()).find(row => row.id === late.id);
  const jobsBefore = await db.select().from(jobs);
  const revisionsBefore = await db.select().from(translationRevisions);
  expect(await run(["--apply"])).toEqual({ status: 0, stdout: JSON.stringify({ count: 4, ids: [restored.id, titleRow.id, otherFlag.id, secondary.id] }) + "\n", stderr: "" });

  const byId = new Map((await list()).map(row => [row.id, row]));
  expect(byId.get(restored.id)).toMatchObject({ flags: ["structure_mismatch"], text: french, htmlVersion: RENDER_VERSION, cardHtml: null });
  expect(byId.get(titleRow.id)).toMatchObject({ flags: [], html: null });
  expect(byId.get(otherFlag.id)?.flags).toEqual(["link_mismatch"]);
  expect(byId.get(secondary.id)).toMatchObject({ flags: [], html: null });
  for (const id of [corrupted.id, wrongLocale.id, human.id, changed.id]) expect(byId.get(id)).toEqual(before.find(row => row.id === id));
  expect(byId.get(late.id)).toEqual(editedBefore);
  expect(await db.select().from(jobs)).toEqual(jobsBefore);
  expect(await db.select().from(translationRevisions)).toEqual(revisionsBefore);
  expect((await view()).get(current.id)).toMatchObject({
    shown: "translation",
    translation: { kind: "primary", title: { text: titleRow.text }, html: expect.stringContaining("La mesure vaut") },
  });
  expect(byId.get(restored.id)?.html).toContain("katex");
  expect(await run(["--apply"])).toEqual({ status: 0, stdout: '{"count":0,"ids":[]}\n', stderr: "" });
});

it("replaces stale quality flags with count warnings and preserves other display exclusions", async () => {
  const db = await createTestDb();
  await addMember(db, "writer", "writer");
  const body = "# 収穫\n\n- りんご\n- 梨\n\n# 準備\n\n冷やしてから出します。";
  const topic = await createTopic(db, "writer", { lang: "ja", body });
  if (!topic.ok) throw new Error(topic.error);
  const [entry] = await db.select().from(entries).where(eq(entries.id, topic.id));
  const input = { entryId: entry.id, sourceHash: entry.sourceHash, field: "body", kind: "primary", engine: "fake", flags: ["quality_mismatch"] };
  const french = "# Récolte\n\n- Pommes et poires\n\n# Préparation\n\nServir frais.";
  const [countOnly, linkFlag, emptySection] = await db.insert(translations).values([
    { ...input, lang: "fr", text: french, htmlVersion: 1 },
    { ...input, lang: "en", text: "# Harvest\n\n- Apples and pears\n\n# Preparation\n\nServe chilled. https://example.org/", flags: ["quality_mismatch", "link_mismatch"] },
    { ...input, lang: "es", text: "# Cosecha\n\n- Manzanas y peras\n\n# Preparación" },
  ]).returning();
  const run = (args: string[]) => captureCli(output => runTranslationQualityRecheck(args, async () => db, output));
  const list = () => db.select().from(translations).orderBy(asc(translations.id));
  const view = async () => (await loadEntryDisplays(db, [{ id: topic.id, kind: "topic", sourceHash: entry.sourceHash, lang: "ja" }], { readLangs: ["fr"], displayLang: "fr" })).get(topic.id);
  const before = await list();
  expect((await view())?.translation).toBeNull();
  const expected = { status: 0, stdout: JSON.stringify({ count: 2, ids: [countOnly.id, linkFlag.id] }) + "\n", stderr: "" };
  expect(await run([])).toEqual(expected);
  expect(await list()).toEqual(before);
  expect(await run(["--apply"])).toEqual(expected);
  const rows = await list();
  expect(rows[0]).toMatchObject({ id: countOnly.id, flags: ["structure_mismatch"], htmlVersion: RENDER_VERSION });
  expect(rows[1]).toMatchObject({ id: linkFlag.id, flags: ["link_mismatch", "structure_mismatch"] });
  expect(rows[2]).toMatchObject({ id: emptySection.id, flags: ["quality_mismatch"] });
  expect((await view())?.translation).toMatchObject({ kind: "primary", html: expect.stringContaining("Pommes et poires") });
});

it("records mixed scripts once when clearing a quality flag, alongside any count warning", async () => {
  const db = await createTestDb();
  await addMember(db, "writer", "writer");
  const topic = await createTopic(db, "writer", { lang: "ja", body: "資源を投入する。\n\n計算が速くなる。" });
  if (!topic.ok) throw new Error(topic.error);
  const [entry] = await db.select().from(entries).where(eq(entries.id, topic.id));
  const input = { entryId: entry.id, sourceHash: entry.sourceHash, field: "body", kind: "primary", engine: "fake" };
  await db.insert(translations).values([
    { ...input, lang: "en", text: "Speed up computing by投入ing resources.", flags: ["quality_mismatch"] },
    { ...input, lang: "ko", text: "자원을投入한다.\n\n계산이 빨라진다.", flags: ["quality_mismatch", "mixed_script"] },
  ]);
  const result = await captureCli(output => runTranslationQualityRecheck(["--apply"], async () => db, output));
  expect(result.status).toBe(0);
  const rows = await db.select().from(translations).orderBy(asc(translations.lang));
  expect(rows.map(row => row.flags)).toEqual([["structure_mismatch", "mixed_script"], ["mixed_script"]]);
});
