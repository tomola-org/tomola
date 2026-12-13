import { and, desc, eq, gt } from "drizzle-orm";
import type { Db } from "~/lib/db/client.server";
import { account, emailChanges, passkey, profiles, user } from "~/lib/db/schema";
import { isDeletedIdentity } from "~/lib/deleted-member";
import { parseEmail } from "~/lib/email";
import { handleKey } from "~/lib/handles";
import { enqueue } from "~/lib/jobs/queue.server";
import { SEND_EMAIL_REASSIGNMENT_NOTICE_JOB } from "~/lib/jobs/mail-kinds";
import { memberMailLocale } from "~/lib/mail/magic-link.server";
import { isOperatorEmail } from "~/lib/operators.server";
import { stopPush } from "~/lib/push/subscriptions.server";
import { lockSigningMember, SigningError } from "~/lib/signing.server";
import { isSuspendedDeletedAddress } from "~/lib/suspended-email.server";
import { previousEmailHash, writeEmailChange } from "./change-email.server";
import { lockEmailAddresses } from "./email-address.server";
import { invalidateEmailLogins } from "./login-method.server";
import { revokeAllCredentials } from "./revoke-credentials.server";

export function findPreviousEmail(db: Db, input: string) {
  const email = parseEmail(input);
  if (!email) throw new SigningError("invalid_email", 400);
  return db.select({ handle: profiles.handle, changedAt: emailChanges.changedAt }).from(emailChanges)
    .innerJoin(profiles, eq(profiles.userId, emailChanges.userId))
    .where(and(eq(emailChanges.previousEmailHash, previousEmailHash(email)), gt(emailChanges.expiresAt, new Date())))
    .orderBy(desc(emailChanges.changedAt), profiles.handle);
}

export async function reassignEmail(db: Db, input: {
  operatorEmail: string; handle: string; email: string; reason: string; identityVerification: string; apply: boolean;
}) {
  const operatorEmail = parseEmail(input.operatorEmail);
  const email = parseEmail(input.email);
  const reason = input.reason.trim();
  const identityVerification = input.identityVerification.trim();
  if (!operatorEmail || !isOperatorEmail(operatorEmail)) throw new SigningError("operator_required", 403);
  if (!email || isOperatorEmail(email)) throw new SigningError("email_unavailable", 400);
  if (!reason || !identityVerification || reason.length > 4000 || identityVerification.length > 4000) throw new SigningError("reassignment_record_required", 400);
  const target = handleKey(input.handle.trim().replace(/^@/, ""));
  return db.transaction(async tx => {
    const [operator] = await tx.select({ id: user.id }).from(user).where(eq(user.email, operatorEmail));
    const [member] = await tx.select({ id: profiles.userId }).from(profiles).where(eq(profiles.handleKey, target));
    if (!operator) throw new SigningError("operator_required", 403);
    if (!member) throw new SigningError("not_a_member");
    if (operator.id === member.id) throw new SigningError("operator_target", 403);
    for (const id of [operator.id, member.id].sort()) await lockSigningMember(tx, id);
    const [currentOperator] = await tx.select({ email: user.email }).from(user).where(eq(user.id, operator.id));
    if (currentOperator?.email !== operatorEmail || !isOperatorEmail(operatorEmail)) throw new SigningError("operator_required", 403);
    const [owner] = await tx.select({ email: user.email, profile: profiles }).from(profiles).innerJoin(user, eq(profiles.userId, user.id))
      .where(eq(user.id, member.id)).for("update", { of: profiles });
    if (!owner || owner.profile.handleKey !== target) throw new SigningError("not_a_member");
    if (isOperatorEmail(owner.email)) throw new SigningError("operator_target", 403);
    if (email === owner.email) throw new SigningError("same_email", 400);

    await lockEmailAddresses(tx, [owner.email, email]);
    const now = new Date();
    const [other] = await tx.select({ id: user.id }).from(user).where(eq(user.email, email));
    if (other || isDeletedIdentity(undefined, email) || isOperatorEmail(email) || await isSuspendedDeletedAddress(tx, email, now)) throw new SigningError("email_unavailable", 409);
    if (!input.apply) return { applied: false as const, handle: owner.profile.handle, email };

    // Complete revocation serializes credential issuance and still sees the previous address.
    if (!(await revokeAllCredentials(tx, member.id, now)).ok) throw new SigningError("not_a_member");
    await invalidateEmailLogins(tx, email);
    await tx.delete(passkey).where(eq(passkey.userId, member.id));
    await tx.delete(account).where(and(eq(account.userId, member.id), eq(account.providerId, "google")));
    await tx.update(profiles).set({ passkeyOnly: false, passkeyRecoveryUntil: null }).where(eq(profiles.userId, member.id));
    await stopPush(tx, member.id, null, "login_credentials_revoked");
    const changedAt = new Date();
    if (!await writeEmailChange(tx, member.id, owner.email, email, changedAt, { operatorId: operator.id, reason, identityVerification })) {
      throw new SigningError("email_unavailable", 409);
    }
    const locale = memberMailLocale(owner.profile.uiLocale, owner.profile.homeArea);
    for (const [recipient, to] of [["previous", owner.email], ["new", email]] as const) {
      await enqueue(tx, SEND_EMAIL_REASSIGNMENT_NOTICE_JOB,
        { to, at: changedAt.toISOString(), locale, recipient }, { runAt: changedAt });
    }
    return { applied: true as const, handle: owner.profile.handle, email };
  });
}
