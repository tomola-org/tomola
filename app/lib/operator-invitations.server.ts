import { and, eq, gt, inArray, isNull, ne, sql } from "drizzle-orm";
import type { Db } from "./db/client.server";
import { invitations, profiles, suspendedEmailHashes, user, villages } from "./db/schema";
import { isDeletedIdentity } from "./deleted-member";
import { parseEmail } from "./email";
import { createSignupInvitation } from "./signup-village.server";
import { normalizeEmail } from "./invitations.server";
import { suspendedEmailHash } from "./suspended-email.server";
import { hitRateLimit, MEMBER_RATE_LIMITS, type RateLimitResult } from "./rate-limit.server";
import { inviteUrl } from "./site-url";
import { lockEmailAddresses } from "./auth/email-address.server";
import { mailLocale } from "./mail/magic-link.server";
import { sendMail } from "./mail/mail.server";
import { signupInvitationMail } from "./mail/signup-invitation.server";
import type { Locale } from "~/paraglide/runtime.js";

// Bound address locks and lookup parameters independently of the daily issuance budget.
export const INVITATION_INPUT_KIB = 8;
export function parseInvitationEmails(values: readonly string[]): string[] | null {
  if (Buffer.byteLength(values.join("\n")) > INVITATION_INPUT_KIB * 1024) return null;
  return [...new Set(values.flatMap(value => value.split(/[\s,;]+/u)).filter(Boolean).map(normalizeEmail))];
}

export type OperatorInvitationStatus = "sent" | "created" | "member" | "existing" | "ineligible" | "invalid" | "self" | "send_failed" | "unknown" | "changed";
export type OperatorInvitationResult = { email: string; status: OperatorInvitationStatus; url?: string };
type BatchError = { error: "changed" | "invalid_village" } | { error: "rate_limited"; rate: RateLimitResult; eligibleCount: number };
type BatchOutcome = { error: null; results: OperatorInvitationResult[] } | BatchError;
class BatchRejected extends Error {
  constructor(readonly outcome: BatchError) { super(outcome.error); }
}

function mailFailureKind(error: unknown): string {
  // Provider messages and arbitrary metadata can contain recipient-bound secrets.
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  const codes = ["EAUTH", "ECONNECTION", "ECONNREFUSED", "ECONNRESET", "ESOCKET", "ETIMEDOUT", "EDNS", "ETLS", "EPROTOCOL", "EENVELOPE", "EMESSAGE", "ESTREAM"];
  if (typeof code === "string" && codes.includes(code)) return code;
  const names = ["Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "URIError", "EvalError", "AggregateError"];
  return error instanceof Error && names.includes(error.name) ? error.name : "Error";
}

// Only a negative SMTP reply or a failure before message transfer proves
// non-delivery. A timeout or disconnect can follow acceptance of the message.
function deliveryRejected(error: unknown, kind: string): boolean {
  const reply = error && typeof error === "object" && "responseCode" in error ? error.responseCode : null;
  if (typeof reply === "number" && Number.isInteger(reply) && reply >= 400 && reply < 600) return true;
  return ["EAUTH", "ECONNREFUSED", "EDNS", "ETLS", "EENVELOPE"].includes(kind);
}

type Batch = { emails: string[]; villageId: string | null; note: string; sendEmail: boolean; locale: Locale };

// Replacement accepts only an id. Reload the original settings, then conditionally
// revoke the pending row when reserving the replacement, even for a stale page.
async function pendingBatch(db: Db, actorId: string, id: string): Promise<Batch> {
  const [row] = await db.select({ email: invitations.email, villageId: invitations.villageId,
    note: invitations.note, locale: invitations.deliveryLocale }).from(invitations)
    .where(and(eq(invitations.id, id), eq(invitations.createdBy, actorId), eq(invitations.deliveryStatus, "pending")));
  const locale = mailLocale(row?.locale);
  if (!row?.email || !locale) throw new BatchRejected({ error: "changed" });
  return { emails: [row.email], villageId: row.villageId, note: row.note ?? "", sendEmail: true, locale };
}

const active = (now: Date) => and(isNull(invitations.usedAt), isNull(invitations.revokedAt), gt(invitations.expiresAt, now));

// Claim and replacement compete for the same pending row. Commit "unknown"
// before contacting the transport so a crash never invites an automatic retry.
const pending = (id: string, actorId: string, email: string) => and(
  eq(invitations.id, id), eq(invitations.createdBy, actorId), eq(invitations.email, email),
  eq(invitations.deliveryStatus, "pending"), active(new Date()),
);

export async function createOperatorInvitations(db: Db, actor: { id: string; email: string }, request: Batch | { reissueId: string }): Promise<BatchOutcome> {
  let batch;
  try {
    batch = await db.transaction(async tx => {
      const [sender] = await tx.select().from(profiles).where(eq(profiles.userId, actor.id)).for("update");
      if (!sender) throw new Error("Invitation sender is unavailable");
      const input = "reissueId" in request ? await pendingBatch(tx, actor.id, request.reissueId) : request;
      const emails = [...new Set(input.emails.map(normalizeEmail))];
      // Profile -> sorted address keys -> village, as in account deletion.
      // Classify only after competing operators have committed.
      const valid = new Set(emails.filter(parseEmail));
      const addresses = [...valid];
      await lockEmailAddresses(tx, addresses);
      const now = new Date();
      const held = await tx.select({ hash: suspendedEmailHashes.hash }).from(suspendedEmailHashes)
        .where(and(inArray(suspendedEmailHashes.hash, addresses.map(suspendedEmailHash)), gt(suspendedEmailHashes.expiresAt, now)));
      const members = await tx.select({ email: sql<string>`lower(${user.email})` }).from(user)
        .where(inArray(sql`lower(${user.email})`, addresses));
      const existing = await tx.select({ email: invitations.email }).from(invitations).where(and(
        inArray(invitations.email, addresses), active(now), "reissueId" in request ? ne(invitations.id, request.reissueId) : undefined,
      ));
      const heldHashes = new Set(held.map(row => row.hash));
      const registered = new Set(members.map(row => row.email));
      const invited = new Set(existing.map(row => row.email));
      const results: OperatorInvitationResult[] = [];
      const eligible: string[] = [];
      for (const email of emails) {
        let status: OperatorInvitationStatus | null = null;
        if (email === normalizeEmail(actor.email)) status = "self";
        else if (isDeletedIdentity(undefined, email) || heldHashes.has(suspendedEmailHash(email))) status = "ineligible";
        else if (!valid.has(email)) status = "invalid";
        else if (registered.has(email)) status = "member";
        else if (invited.has(email)) status = "existing";
        if (status) results.push({ email, status });
        else eligible.push(email);
      }
      if (eligible.length) {
        const rate = await hitRateLimit(tx, { key: `member:invitation:${actor.id}`, ...MEMBER_RATE_LIMITS.invitation, cost: eligible.length, now });
        // Roll back a refused reservation; rejected addresses never consume slots.
        if (!rate.allowed) {
          const count = rate.count - eligible.length;
          throw new BatchRejected({ error: "rate_limited", eligibleCount: eligible.length,
            rate: { ...rate, count, remaining: Math.max(0, rate.limit - count) } });
        }
      }
      const created = [];
      for (const email of eligible) {
        if ("reissueId" in request) {
          const replaced = await tx.update(invitations).set({ revokedAt: now, deliveryLocale: null })
            .where(pending(request.reissueId, actor.id, email)).returning({ id: invitations.id });
          if (!replaced.length) throw new BatchRejected({ error: "changed" });
        }
        const invitation = await createSignupInvitation(tx, actor.id, email, input.villageId, input.note, input.sendEmail ? input.locale : null);
        if (!invitation) throw new BatchRejected({ error: "invalid_village" });
        created.push(invitation);
      }
      const [village] = input.villageId ? await tx.select({ name: villages.name }).from(villages).where(eq(villages.id, input.villageId)) : [];
      return { input, emails, results, created, sender, villageName: village?.name ?? null };
    });
  } catch (error) {
    if (error instanceof BatchRejected) return error.outcome;
    throw error;
  }
  const { input } = batch;
  for (const invitation of batch.created) {
    const url = inviteUrl(invitation.token);
    if (!input.sendEmail) batch.results.push({ email: invitation.email, status: "created", url });
    else {
      const claimed = await db.update(invitations).set({ deliveryStatus: "unknown", deliveryLocale: null })
        .where(pending(invitation.id, actor.id, invitation.email)).returning({ id: invitations.id });
      if (!claimed.length) {
        batch.results.push({ email: invitation.email, status: "changed" });
        continue;
      }
      const inFlight = and(eq(invitations.id, invitation.id), eq(invitations.deliveryStatus, "unknown"));
      try {
        await sendMail(signupInvitationMail({ to: invitation.email, url, locale: input.locale, sender: batch.sender,
          note: input.note, village: batch.villageName }));
      } catch (error) {
        const kind = mailFailureKind(error);
        if (!deliveryRejected(error, kind)) {
          console.error(`[invitations] Email delivery unknown: ${kind}`);
          batch.results.push({ email: invitation.email, status: "unknown" });
          continue;
        }
        console.error(`[invitations] Email delivery failed: ${kind}`);
        await db.update(invitations).set({ deliveryStatus: "failed",
          revokedAt: sql`case when ${invitations.usedAt} is null then coalesce(${invitations.revokedAt}, now()) else ${invitations.revokedAt} end`,
        }).where(inFlight);
        batch.results.push({ email: invitation.email, status: "send_failed" });
        continue;
      }
      // A failed receipt write must leave the outcome unknown, never revoke a sent link.
      await db.update(invitations).set({ deliveryStatus: "sent" }).where(inFlight);
      batch.results.push({ email: invitation.email, status: "sent" });
    }
  }
  const byEmail = new Map(batch.results.map(result => [result.email, result]));
  return { error: null, results: batch.emails.map(email => byEmail.get(email)!) };
}
