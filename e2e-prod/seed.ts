import { EMBED_OWNER, EMBED_READER, EMBED_SLUG, EMBED_TITLE } from "./village-embed-fixtures";
import { createTopic } from "../app/lib/entries.server";
import { seedArticleReading } from "./seed-article-reading";
// Seed production-build browser tests (e2e-prod/): create invitations for the email arguments and print one invitation URL per line to stdout.
// Run before starting the production build, against DATABASE_URL or PGLITE_DATA_DIR. For PostgreSQL, run pnpm db:migrate first.
import { closeDb, getDb } from "../app/lib/db/client.server";
import { createInvitation } from "../app/lib/invitations.server";
import { inviteUrl } from "../app/lib/site-url";
import { seedMembers } from "../e2e/seed-members";
import { FRENCH_DRAFT, PROD_MEMBERS } from "./member-fixtures";
import { seedEarlyActions } from "../e2e/seed-early-actions";
import { account, user, villages, villageMembers } from "../app/lib/db/schema";
import { eq, inArray } from "drizzle-orm";
import fs from "node:fs";
import path from "node:path";
import { createDraft } from "../app/lib/drafts.server";
import { randomUUID } from "node:crypto";

const db = await getDb();
await seedMembers(db, process.env.E2E_SEED_DIR!, process.env.BETTER_AUTH_URL!, PROD_MEMBERS);
const [frenchAuthor] = await db.select({ id: user.id }).from(user).where(eq(user.email, "language_fallback_prod@example.com"));
const frenchDraft = await createDraft(db, frenchAuthor.id, { kind: "topic", body: FRENCH_DRAFT, lang: "other" }, { via: "api" });
if (!frenchDraft.ok) throw new Error(frenchDraft.error);
fs.writeFileSync(path.join(process.env.E2E_SEED_DIR!, "language-draft.json"), JSON.stringify({ id: frenchDraft.id }));
await seedEarlyActions(db, process.env.E2E_SEED_DIR!);
await seedArticleReading(db, process.env.E2E_SEED_DIR!);
if (process.env.VILLAGES === "1") {
  const members = await db.select({ id: user.id, email: user.email }).from(user).where(inArray(user.email, [EMBED_OWNER, EMBED_READER]));
  const owner = members.find(member => member.email === EMBED_OWNER)!.id;
  const reader = members.find(member => member.email === EMBED_READER)!.id;
  const [village] = await db.insert(villages).values({ slug: EMBED_SLUG, kind: "open", name: "Garden blog" }).returning();
  await db.insert(villageMembers).values([{ villageId: village.id, userId: owner, role: "owner" }, { villageId: village.id, userId: reader }]);
  const topic = await createTopic(db, owner, { lang: "en", title: EMBED_TITLE, body: "Spring is the time to plant flowers.", village: EMBED_SLUG }, { now: new Date("2024-01-01T00:00:00Z") });
  if (!topic.ok) throw new Error(topic.error);
}
if (process.env.E2E_MOTION_FIXTURES === "1") await (await import("./seed-motion-figures")).seedMotionFigures(db, process.env.E2E_SEED_DIR!);
if (process.env.E2E_GOOGLE_LOGIN === "1") {
  const members = await db.select({ id: user.id, email: user.email }).from(user)
    .where(inArray(user.email, ["google_reauthentication@example.com", "google_disconnect@example.com"]));
  await db.insert(account).values(members.map(member => ({
    id: randomUUID(), userId: member.id, providerId: "google", accountId: member.email.split("@")[0],
  })));
}
for (const email of process.argv.slice(2)) {
  const { token } = await createInvitation(db, { email });
  console.log(inviteUrl(token));
}
await closeDb(db);
process.exit(0);
