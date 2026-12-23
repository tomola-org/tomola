import { afterEach, expect, it, vi } from "vitest";
import { manageMemberLoginMethods } from "~/lib/auth/passkeys.server";
import { account, passkey } from "~/lib/db/schema";
import { addMember } from "./helpers/db";
import { holdTx, waitForLockWait } from "./helpers/pg-concurrency";
import { createScratchDb, REAL_PG_URL } from "./helpers/pg-real";
import { signingCredential } from "./helpers/signing";

afterEach(() => vi.unstubAllEnvs());

it.skipIf(!REAL_PG_URL)("serializes removal of the final passkey against Google disconnection", { tags: ["postgres"] }, async () => {
  vi.stubEnv("OPERATOR_EMAILS", "manager@example.com,listed@example.com");
  vi.stubEnv("GOOGLE_LOGIN", "1");
  vi.stubEnv("GOOGLE_CLIENT_ID", "fixture-client");
  vi.stubEnv("GOOGLE_CLIENT_SECRET", "fixture-secret");
  const scratch = await createScratchDb();
  try {
    const first = await scratch.open("remove-key"), second = await scratch.open("disconnect-google");
    const admin = await scratch.admin();
    const operator = { id: "manager", email: "manager@example.com" };
    await addMember(first, "manager", "manager");
    await addMember(first, "listed", "listed");
    await signingCredential(first, "listed");
    await first.insert(account).values({ id: "linked", userId: "listed", providerId: "google", accountId: "fixture" });
    const held = holdTx(first, tx => manageMemberLoginMethods(tx, operator, "listed", { kind: "remove-all-passkeys" }));
    await held.ready;
    const unlink = manageMemberLoginMethods(second, operator, "listed", { kind: "unlink-google" });
    const rejected = expect(unlink).rejects.toMatchObject({ code: "operator_last_method" });
    try { await waitForLockWait(admin, "disconnect-google"); }
    finally { await held.commit(); }
    await rejected;
    expect(await first.$count(passkey)).toBe(0);
    expect(await first.$count(account)).toBe(1);
  } finally { await scratch.drop(); }
});
