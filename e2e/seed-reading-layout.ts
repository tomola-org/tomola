import fs from "node:fs";
import path from "node:path";
import { eq, inArray, sql } from "drizzle-orm";
import sharp from "sharp";
import type { Db } from "../app/lib/db/client.server";
import { entries, jobs, nushiAnswers, nushiRequests, translations, user, villageMembers, villages } from "../app/lib/db/schema";
import { createReply, createTopic, editEntry } from "../app/lib/entries.server";
import { putMedia, putUploadedMedia } from "../app/lib/media-store.server";
import { rewriteMedia } from "../app/lib/media-processing.server";
import { nushiEnabled, nushiPlaceEnabled } from "../app/lib/nushi-config.server";
import { processNushiRequest, resolveNushiCompleter } from "../app/lib/nushi.server";
import { motionImage } from "../tests/helpers/motion-images";

export async function seedReadingLayout(db: Db, dir: string) {
  const [member] = await db.select({ id: user.id }).from(user).where(eq(user.email, "reading_layout@example.com"));
  const passages = {
    ja: "読む人が考えを追い、節のつながりを確かめながら文章を読み進める。",
    "zh-Hans": "读者沿着文章的思路，逐节阅读，并随时回到需要重新思考的段落。",
    "zh-Hant": "讀者沿著文章的思路，逐節閱讀，並隨時回到需要重新思考的段落。",
    ko: "독자는 글의 흐름을 따라 각 절을 읽고 필요한 문단으로 돌아와 생각을 확인한다.",
    en: "Readers follow an idea through each section and return to a passage to consider it again. ",
  };
  const topics: Record<string, number> = {};
  const at = new Date("2025-12-02T12:00:00Z");
  for (const [lang, passage] of Object.entries(passages)) {
    const heading = lang === "ja" ? "節のつながりを確かめながら文章を読む" : passage;
    const body = Array.from({ length: 3 }, (_, i) => `## ${heading} ${i + 1}\n\n${passage.repeat(12)}`).join("\n\n");
    const topic = await createTopic(db, member.id, { lang, title: passage, body }, { now: at });
    if (!topic.ok) throw new Error(`reading layout fixture failed: ${lang}: ${topic.error}`);
    topics[lang] = topic.id;
  }
  const noHeadings = await createTopic(db, member.id, { lang: "ja", title: "節のない文章を読む", body: passages.ja.repeat(4) }, { now: at });
  if (!noHeadings.ok) throw new Error("reading layout fixture without headings failed");

  const diagram = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="960" height="280" viewBox="0 0 960 280">
    <rect width="960" height="280" fill="#eef4fa"/>
    <path d="M48 56h864 M48 112h864 M48 168h864 M48 224h864" stroke="#becedc"/>
    <path d="M48 224 L192 192 336 208 480 116 624 146 768 76 912 56" fill="none" stroke="#245aac" stroke-width="4"/>
  </svg>`);
  const images = await Promise.all([960, 670, 320].map(async width => {
    const { data, info } = await sharp(diagram).resize({ width }).webp().toBuffer({ resolveWithObject: true });
    return putMedia(db, member.id, { bytes: data, width, height: info.height });
  }));
  const [wide, medium, small] = images;
  const motion = await putUploadedMedia(db, member.id, await rewriteMedia((await motionImage("gif", 4, 960, 280, 750)).bytes));
  const figureTopics: Record<string, number> = {};
  for (const lang of ["ja", "en"] as const) {
    const [title, heading, caption, motionHeading] = lang === "ja"
      ? ["観測値の推移", "観測結果", "図の説明。折れ線で観測値の推移を示す。", "観測値の動き"]
      : ["Changes in the observations", "Observations", "Figure caption. The line shows how the observations change over time.", "Motion in the observations"];
    const body = [
      `## ${heading}`, passages[lang].repeat(6),
      `[![Wide diagram](${wide.url})](/help)`, caption,
      `![Medium diagram](${medium.url})`, `![Small diagram](${small.url})`,
      `## ${motionHeading}`, passages[lang].repeat(12), `[![Motion diagram](${wide.url})](${motion.url})`,
      `## ${title}`, passages[lang].repeat(8),
    ].join("\n\n");
    const topic = await createTopic(db, member.id, { lang, title, body }, { now: at });
    if (!topic.ok) throw new Error(`reading figure fixture failed: ${lang}: ${topic.error}`);
    figureTopics[lang] = topic.id;
  }
  const ids = [...Object.values(topics), ...Object.values(figureTopics), noHeadings.id];
  await db.delete(jobs).where(inArray(sql<number>`(${jobs.payload}->>'entryId')::bigint`, ids));
  fs.writeFileSync(path.join(dir, "reading-layout.json"), JSON.stringify({ topics, noHeadingsId: noHeadings.id, figureTopics, motionUrl: motion.url }));
  await seedPrintLayout(db, dir, diagram, topics.ja);
}

async function seedPrintLayout(db: Db, dir: string, diagram: Buffer, relatedId: number) {
  const [member] = await db.select({ id: user.id }).from(user).where(eq(user.email, "print_reader@example.com"));
  const image = await putMedia(db, member.id, { bytes: await sharp(diagram).webp().toBuffer(), width: 960, height: 280 });
  const annex = await putMedia(db, member.id, { bytes: await sharp(diagram).flop().webp().toBuffer(), width: 960, height: 280 });
  const { data, info } = await sharp(diagram).resize({ width: 320 }).webp().toBuffer({ resolveWithObject: true });
  const sample = await putMedia(db, member.id, { bytes: data, width: info.width, height: info.height });
  const math = String.raw`$$
\int_0^1 x^2\,dx = \frac{1}{3}
$$`;
  const inline = String.raw`$x^2$`;
  const shared = [
    math,
    "| Input | Result |\n| --- | --- |\n| 1 | 1 |\n| 2 | 4 |",
    '```text\n' + "observation_".repeat(10) + '\n```',
  ];
  const body = (lang: "ja" | "en") => {
    const ja = lang === "ja";
    return [
      ja ? "## 観測と式" : "## Observations and formulas",
      ja ? `式の ${inline} は、観測した値を二乗することを表す。次の行に、積分で求めた値を示す。[^note]`
        : `The expression ${inline} is the square of the observed value. The next line gives its integral.[^note]`,
      ...shared,
      ja ? "## 図から読む" : "## Reading the diagram",
      `![${ja ? "観測値の折れ線グラフ" : "Line chart of the observations"}](${image.url})`,
      ...Array(3).fill(ja
        ? "折れ線の各点は、決まった間隔で記録した値を表す。隣り合う二つの点の差を読むと、値の変化を確かめられる。"
        : "Each point marks a measurement at a regular interval. The difference between two successive points shows the change in value."),
      ja ? "## 値を比べる" : "## Comparing values",
      ja ? `[読み方の例](/t/${relatedId})` : `[An example of reading](/t/${relatedId})`,
      ja ? ":::details[補足の図]" : ":::details[Supplementary diagram]",
      `![${ja ? "補足の折れ線グラフ" : "Supplementary line chart"}](${annex.url})`,
      ":::",
      ja ? "[^note]: この例では、観測の間隔は一定とする。" : "[^note]: The observations are equally spaced in this example.",
    ].join("\n\n");
  };
  const village = nushiEnabled() && nushiPlaceEnabled() ? await db.insert(villages).values({ slug: "print-observations", kind: "open", name: "Observations" }).returning().then(([row]) => row) : null;
  if (village) await db.insert(villageMembers).values({ villageId: village.id, userId: member.id, role: "owner" });
  const title = "観測値の変化を読む";
  const createdAt = new Date(Date.now() - 60 * 60_000);
  const topic = await createTopic(db, member.id, { lang: "ja", title, body: "観測値を図と式で比べる。", village: village?.slug ?? undefined }, { now: createdAt });
  if (!topic.ok) throw new Error(`print topic fixture failed: ${topic.error}`);
  const edit = await editEntry(db, member.id, topic.id, { title, body: body("ja") });
  if (!edit.ok) throw new Error(`print topic edit failed: ${edit.error}`);
  const call = village ? "\n\n@nushi 観測値の読み方を教えてください。" : "";
  const reply = await createReply(db, member.id, topic.id, { lang: "ja", body: `図と式を比べると、${inline} の意味を確かめられる。${call}` });
  if (!reply.ok) throw new Error(`print reply fixture failed: ${reply.error}`);
  const branch = await createReply(db, member.id, topic.id, {
    lang: "ja", parentId: reply.id, body: `同じ間隔で測ると、隣り合う値を比較できる。\n\n![観測値の例](${sample.url})`,
  });
  if (!branch.ok) throw new Error(`print branch fixture failed: ${branch.error}`);
  const [source] = await db.select({ sourceHash: entries.sourceHash, mentionRevision: entries.mentionRevision }).from(entries).where(eq(entries.id, topic.id));
  await db.insert(translations).values([
    { ...source, entryId: topic.id, field: "title", lang: "en", kind: "primary", engine: "fake", text: "Reading changes in the observations" },
    { ...source, entryId: topic.id, field: "body", lang: "en", kind: "primary", engine: "fake", text: body("en") },
  ]);
  if (village) {
    const [request] = await db.select({ id: nushiRequests.id }).from(nushiRequests).where(eq(nushiRequests.entryId, reply.id));
    if (!request) throw new Error("Missing print answer request fixture");
    const fake = resolveNushiCompleter();
    await processNushiRequest(db, request.id, { completer: { ...fake, async complete(prompt) {
      const result = await fake.complete(prompt);
      const { status, readings } = JSON.parse(result.text);
      const text = "折れ線の点は測定の順番を表します。隣り合う点の値を比べると変化が分かります。".repeat(21);
      return { ...result, text: JSON.stringify({ status, readings: [0, 1, 2].map(() => ({ ...readings[0], text })) }) };
    } } });
    const [answer] = await db.select({ id: nushiAnswers.id }).from(nushiAnswers).where(eq(nushiAnswers.requestId, request.id));
    if (!answer) throw new Error("Missing print answer fixture");
    await db.delete(jobs).where(sql`${jobs.payload}->>'requestId' = ${request.id} or ${jobs.payload}->>'answerId' = ${String(answer.id)}`);
  }
  await db.delete(jobs).where(inArray(sql<number>`(${jobs.payload}->>'entryId')::bigint`, [topic.id, reply.id, branch.id]));
  fs.writeFileSync(path.join(dir, "print-layout.json"), JSON.stringify({ topicId: topic.id, replyId: reply.id, branchId: branch.id }));
}
