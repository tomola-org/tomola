import fs from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { Db } from "../app/lib/db/client.server";
import { entries, entryReadingCounts, translations, user, villageMembers, villages } from "../app/lib/db/schema";
import { sourceHash } from "../app/lib/source-hash.server";
import { REPLIES_PER_PAGE } from "../app/lib/pagination";
import { villagesEnabled } from "../app/lib/villages-enabled.server";
import { createTopic } from "../app/lib/entries.server";

// Both the text and the notes are taller than a screen.
const filler = "読み終わりを確かめるための文です。".repeat(150);
const annotated = `注のある文。[^1]\n\n${filler}\n\n${filler}\n\n[^1]: 短い注。${filler}${filler}`;

export async function seedReadingCounts(db: Db, dir: string) {
  const ids: number[] = [];
  for (const name of ["first", "next", "hidden", "landing", "notes"]) {
    const [author] = await db.select().from(user).where(eq(user.email, `reading_counts_${name === "next" || name === "notes" ? "first" : name}@example.com`));
    let village: string | null = null;
    if (name === "landing" && villagesEnabled()) {
      const [row] = await db.insert(villages).values({ slug: "reading-counts-fixture", kind: "open" }).returning();
      await db.insert(villageMembers).values({ userId: author.id, villageId: row.id, role: "owner" });
      village = row.slug;
    }
    const topic = await createTopic(db, author.id, { ...(village ? { village } : {}), lang: "ja", title: `Reading counts ${name}`, body: name === "notes" ? annotated : `読む回数 ${name}。` }, { now: new Date("2025-10-01T00:00:00Z") });
    if (!topic.ok) throw new Error(topic.error);
    const [source] = await db.select().from(entries).where(eq(entries.id, topic.id));
    await db.insert(translations).values({ entryId: topic.id, lang: "en", field: "body", kind: "primary", text: `Reading counts body ${name}.`, sourceHash: source.sourceHash, engine: "fake" });
    if (name === "first") {
      const body = "頁送りを確かめる返信。";
      const hash = sourceHash(null, body, "ja");
      const replies = await db.insert(entries).values(Array.from({ length: REPLIES_PER_PAGE + 1 }, () => ({
        kind: "reply" as const, threadId: topic.id, authorId: author.id, lang: "ja", body, sourceHash: hash,
        createdAt: new Date("2025-10-01T00:00:00Z"),
      }))).returning({ id: entries.id });
      // Pagination must not spend the shared anonymous translation allowance.
      await db.insert(translations).values(replies.map(reply => ({
        entryId: reply.id, lang: "en", field: "body", kind: "primary" as const, text: "Reading pagination fixture.", sourceHash: hash, engine: "fake",
      })));
    }
    if (village) await db.insert(entryReadingCounts).values({ entryId: topic.id, day: "2025-10-01", method: "browser", isTranslated: false, count: 918273 });
    ids.push(topic.id);
  }
  fs.writeFileSync(path.join(dir, "reading-counts.json"), JSON.stringify(ids));
}
