import { z } from "zod";

const seq = z.string().regex(/^(0|[1-9][0-9]{0,18})$/).refine(s => BigInt(s) <= 9223372036854775807n);
const uuid = z.uuidv4().lowercase();
const point = z.strictObject({ seq, last_id: uuid });
const event = z.strictObject({
  stream: uuid, seq, previous: uuid, operation: uuid, subject: uuid,
  kind: z.enum(["bind", "resume", "withdraw", "delete-post", "purge-post", "erase-stance", "leave-keep",
    "leave-delete", "erase-person", "hold", "prune-copy", "consent", "restrict", "release", "erase-media",
    "erase-chat", "review", "change-source", "access", "erase-draft"]),
  recorded_at: z.iso.datetime({ precision: 3 }),
});
const journal = z.strictObject({ stream: uuid, base: point, head: point, events: z.array(event) });
export type Receipt = z.infer<typeof event>;
export type Journal = z.infer<typeof journal>;

export function check(value: unknown): asserts value {
  if (!value) throw new Error("Unsafe erasure replay");
}

// The operator supplies the stopped journal's trusted head independently of
// the restored database. This check detects discontinuities, not a forged head.
export function readJournal(input: string): Journal {
  const data = journal.parse(JSON.parse(input));
  let { seq, last_id } = data.base;
  const seen = new Set([last_id]);
  for (const row of data.events) {
    check(row.stream === data.stream && BigInt(row.seq) === BigInt(seq) + 1n);
    check(row.previous === last_id && !seen.has(row.operation));
    check((row.seq === "1") === (row.kind === "bind"));
    seen.add(row.operation);
    seq = row.seq;
    last_id = row.operation;
  }
  check(seq === data.head.seq && last_id === data.head.last_id);
  return data;
}

// A backup can include a committed prefix of this export. A sequence number
// alone cannot identify the branch, even on a retry after a lost response.
export function pendingReceipts(data: Journal, cursor: { stream: string; seq: string; last_id: string }): Receipt[] {
  const offset = BigInt(cursor.seq) - BigInt(data.base.seq);
  check(cursor.stream === data.stream && BigInt(cursor.seq) > 0n && offset >= 0n && offset <= data.events.length);
  check(cursor.last_id === (offset === 0n ? data.base.last_id : data.events[Number(offset) - 1].operation));
  return data.events.slice(Number(offset));
}
