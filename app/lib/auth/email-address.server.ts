import { createHmac, hkdfSync } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Tx } from "~/lib/db/client.server";
import { normalizeEmail } from "~/lib/invitations.server";
import { authSecret } from "./secret.server";

// Rate-limit keys and logged recipients use HMAC-SHA256 of the email address, not the address itself, keeping personal data out of tables and logs. Unknown-address requests are also counted,
// so anyone can create address entries in the table. Log only the prefix. Derive the key from BETTER_AUTH_SECRET with HKDF using distinct info for this purpose,
// preventing readers of the table or logs from hashing candidate addresses to match them, as they could with unkeyed SHA-256.
const ADDRESS_HKDF_INFO = "tomola magic-link address v1";
const addressKeys = new Map<string, Buffer>();
export function addressHasher(secret: string): (email: string) => string {
  let key = addressKeys.get(secret);
  if (!key) {
    key = Buffer.from(hkdfSync("sha256", secret, "", ADDRESS_HKDF_INFO, 32));
    addressKeys.set(secret, key);
  }
  const hmacKey = key;
  return (email) => createHmac("sha256", hmacKey).update(email, "utf8").digest("hex");
}

export const emailAddressLockKey = (hash: string) => `magic-link-code:email:${hash}`;

export async function lockEmailAddressKey(tx: Tx, key: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

export async function lockEmailAddresses(tx: Tx, addresses: readonly string[], secret = authSecret()) {
  const hash = addressHasher(secret);
  const keys = [...new Set(addresses.map(email => emailAddressLockKey(hash(normalizeEmail(email)))))].sort();
  for (const key of keys) await lockEmailAddressKey(tx, key);
}
