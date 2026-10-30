import type { Pool, PoolClient } from 'pg';

type Database = Pool | PoolClient;

function disposable() {
  if (
    process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
    process.env.NODE_ENV !== 'test'
  )
    throw new Error('Synthetic throttle reset requires disposable test mode');
}

/**
 * Clear the transient per-address and per-account attempt ledger.
 *
 * `identity_attempt` is a rate-limit ledger, not domain state: activation,
 * password and factor attempts are counted per client address and per account
 * in a rolling window. Every integration spec's synthetic actors originate from
 * the same loopback address, so without a reset the first spec that exhausts a
 * bucket silently denies actor creation in a later spec — an ordering-dependent
 * failure that looks like a product regression.
 *
 * This does not weaken the control. The limiter itself is unchanged and is
 * still asserted directly (including an exhausted bucket) in the invitation and
 * MFA specs; only the synthetic ledger between independent specs is cleared.
 */
export async function resetAttemptLedger(database: Database) {
  disposable();
  await database.query('DELETE FROM identity_attempt');
}
