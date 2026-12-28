import { trialParticipationRequired } from "~/lib/notice-sources.server";
import { and, eq, getTableColumns } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "~/lib/db/client.server";
import { memberConsents, profiles, user } from "~/lib/db/schema";
import { isDeletedIdentity } from "./deleted-member";
import * as consent from "~/lib/trial-consent";
import type { TrialInput, TrialProfile } from "~/lib/trial-consent";
import { operatorConfig } from "~/lib/operator-config.server";

export const trialPolicy = () => operatorConfig().participation;
export const isExcludedCountry = (country: string | null | undefined) => consent.isExcludedCountry(country, trialPolicy());
export const needsTrialConsent = (profile: TrialProfile) => consent.needsTrialConsent(profile, trialPolicy());
export const hasStanceConsent = (profile: Parameters<typeof consent.hasStanceConsent>[0]) => consent.hasStanceConsent(profile, trialPolicy());
export const validateTrialInput = (input: TrialInput) => consent.validateTrialInput(input, trialPolicy());

// During the rolling upgrade, old and new writers update the profile and
// the database synchronizes the corresponding consent. Neither side alone,
// nor two different versions or dates, can authorize an action.
const trial = alias(memberConsents, "trial_consent");
const stance = alias(memberConsents, "stance_consent");
const trialOn = and(eq(trial.userId, profiles.userId), eq(trial.purpose, "trial"),
  eq(trial.version, profiles.trialConsentVersion), eq(trial.acceptedAt, profiles.trialConsentAt));
const stanceOn = and(eq(stance.userId, profiles.userId), eq(stance.purpose, "stance"),
  eq(stance.version, profiles.stanceConsentVersion), eq(stance.acceptedAt, profiles.stanceConsentAt));

// The signed-in member's profile and their own export use the same snapshot.
export async function readOwnProfileRow(db: Db, userId: string) {
  const [row] = await db.select({
    ...getTableColumns(profiles),
    trialConsentVersion: trial.version, trialConsentAt: trial.acceptedAt,
    stanceConsentVersion: stance.version, stanceConsentAt: stance.acceptedAt,
    email: user.email,
  }).from(profiles).innerJoin(user, eq(user.id, profiles.userId))
    .leftJoin(trial, trialOn).leftJoin(stance, stanceOn)
    .where(eq(profiles.userId, userId));
  if (!row) return null;
  const { email, ...profile } = row;
  return isDeletedIdentity(userId, email) ? null : profile;
}

// Read after acquiring the profile lock. A statement that had to wait on
// that lock could otherwise see the prior consent through a join.
export async function hasLockedStanceConsent(db: Db, userId: string) {
  const [record] = await db.select({ stanceConsentVersion: stance.version, stanceConsentAt: stance.acceptedAt })
    .from(profiles).innerJoin(stance, stanceOn).where(eq(profiles.userId, userId));
  return !!record && hasStanceConsent(record);
}

export function trialConsentValues(input: TrialInput, now = new Date()) {
  return { residenceCountry: input.residenceCountry, adultConfirmedAt: trialPolicy().minimumAge > 0 ? now : null, trialConsentVersion: trialPolicy().trialConsentVersion, trialConsentAt: now };
}
export async function saveTrialConsent(db: Db, userId: string, input: TrialInput, opts: { now?: Date } = {}) {
  if (!trialParticipationRequired()) return { ok: false as const, error: "unavailable" as const };
  const error = validateTrialInput(input);
  // Existing members may still read, but this declaration must immediately stop writes.
  if (error === "country_excluded") await db.update(profiles).set({ residenceCountry: input.residenceCountry }).where(eq(profiles.userId, userId));
  if (error) return { ok: false as const, error };
  const rows = await db.update(profiles).set(trialConsentValues(input, opts.now)).where(eq(profiles.userId, userId)).returning({ id: profiles.userId });
  return rows.length ? { ok: true as const } : { ok: false as const, error: "not_found" as const };
}
export async function setStanceConsent(db: Db, userId: string, agree: boolean, version: number) {
  if (agree && version !== trialPolicy().stanceConsentVersion) return { ok: false as const, error: "consent_changed" as const };
  return db.transaction(async tx => {
    // Same lock as stance selection: a withdrawal of consent cannot race with a new choice.
    const [profile] = await tx.select({ id: profiles.userId }).from(profiles).where(eq(profiles.userId, userId)).for("update");
    if (!profile) return { ok: false as const, error: "not_found" as const };
    await tx.update(profiles).set({ stanceConsentVersion: agree ? trialPolicy().stanceConsentVersion : null, stanceConsentAt: agree ? new Date() : null }).where(eq(profiles.userId, userId));
    return { ok: true as const };
  });
}
