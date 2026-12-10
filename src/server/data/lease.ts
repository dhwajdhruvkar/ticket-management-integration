// A database-backed "only one at a time" claim, shared by every server instance.
// It reuses the PublicRateLimit table (id, count, resetAt), so no migration is
// needed; resetAt is the lease expiry, so a crashed holder cannot block for ever.

import { createHash, randomInt } from "node:crypto";
import { getStore } from "./index";

const leaseId = (name: string) => `lease:${createHash("sha256").update(name).digest("hex")}`;

/** Returns a release function, or null when someone else holds the lease. */
export async function acquireLease(name: string, ttlMs = 120_000): Promise<null | (() => Promise<void>)> {
  const store = await getStore();
  const id = leaseId(name);
  const owner = randomInt(1, 2_000_000_000); // lets a holder tell its own claim from a later one
  const at = Date.now();
  const row = { count: owner, resetAt: new Date(at + ttlMs).toISOString() };
  let won = false;
  try {
    won = await store.transaction(async (tx) => {
      const current = await tx.publicRateLimits.get(id);
      if (!current) {
        await tx.publicRateLimits.create({ id, ...row });
        return true;
      }
      if (Date.parse(current.resetAt) > at) return false;
      return !!(await tx.publicRateLimits.updateIf(id, { count: current.count }, row));
    });
  } catch {
    return null; // a losing concurrent insert or serialization conflict: someone else has it
  }
  if (!won) return null;
  return async () => {
    await store.transaction(async (tx) => {
      const current = await tx.publicRateLimits.get(id);
      if (current?.count === owner) await tx.publicRateLimits.remove(id);
    });
  };
}
