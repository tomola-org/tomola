import { eq } from "drizzle-orm";
import type { Db } from "~/lib/db/client.server";
import { entries } from "~/lib/db/schema";
import { deleteStanceRecord, loadOwnStances, setStance, type SetStanceInput } from "~/lib/stances.server";

export async function readQuestionSourceHash(db: Db, questionId: number): Promise<string | null> {
  const [row] = await db.select({ sourceHash: entries.sourceHash }).from(entries).where(eq(entries.id, questionId));
  return row?.sourceHash ?? null;
}

export async function readStanceToken(db: Db, userId: string, questionId: number) {
  return (await loadOwnStances(db, userId, [questionId])).get(questionId)?.stanceToken ?? "";
}

export async function deleteCurrentStance(db: Db, userId: string, questionId: number) {
  return deleteStanceRecord(db, userId, questionId, await readStanceToken(db, userId, questionId));
}

export async function setCurrentStance(db: Db, userId: string, input: Omit<SetStanceInput, "stanceToken" | "questionSourceHash" | "questionView">, opts?: { now?: Date }) {
  const questionSourceHash = input.position === null ? null : await readQuestionSourceHash(db, input.questionId);
  const stanceToken = await readStanceToken(db, userId, input.questionId);
  return setStance(db, userId, { ...input, stanceToken, questionSourceHash, questionView: "original" }, opts);
}
