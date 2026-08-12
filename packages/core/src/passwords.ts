import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { ScryptParams } from '@lattice/db';

/**
 * Password hashing. One algorithm, one comparison, and no way to read a hash back out.
 *
 * WHY SCRYPT AND NOT ARGON2. `argon2` is a native module, and every app in this repo runs
 * straight from TypeScript source through `tsx` with no build step — a native dependency turns
 * `pnpm install` on a fresh machine into a compiler problem. `node:crypto.scrypt` is built in,
 * memory-hard, and good enough for a studio of a dozen people. The `principal_credential` table
 * records `algorithm` and `params` PER ROW rather than per deployment precisely so this is a
 * swap and not a migration: raise `N`, or write an argon2id branch, and old rows keep verifying
 * against the parameters they were made with until their owner next types their password.
 *
 * THREE RULES THIS FILE EXISTS TO KEEP.
 *
 *   1. The salt is per credential and comes from `randomBytes`. A shared or derived salt makes a
 *      single rainbow table work against every account at once.
 *   2. Comparison is `timingSafeEqual` over the raw derived keys, never `===` over base64. The
 *      length check in front of it is not a timing leak worth caring about — a derived key's
 *      length is a function of `params`, which is not secret.
 *   3. Nothing here returns, logs, or stringifies a hash. `verifyPassword` answers a boolean.
 *      `StoredCredential` is what goes into the table and is never handed to a caller.
 *
 * NOT here: how many attempts are allowed. That is a rate question, not a hashing one, and it
 * lives with `login` in `accounts.ts`.
 */

/**
 * The parameters new credentials are made with.
 *
 * `N = 2^15` costs roughly 60–100 ms per hash on the hardware this runs on, which is the point:
 * a login is one hash and an offline attacker needs the same 60 ms per guess. `maxmem` has to be
 * raised alongside `N` or Node refuses the call with an unhelpful error — 128 * N * r is the
 * requirement, and the default 32 MB is not enough at N = 32768.
 */
export const DEFAULT_SCRYPT_PARAMS: ScryptParams = { N: 32768, r: 8, p: 1, keylen: 32 };

const SALT_BYTES = 16;

export interface StoredCredential {
  algorithm: 'scrypt';
  params: ScryptParams;
  /** base64. */
  salt: string;
  /** base64 derived key. */
  hash: string;
}

function maxmemFor(params: ScryptParams): number {
  // Node's default cap is 32 MiB and scrypt needs 128 * N * r. Doubling the requirement leaves
  // room for the parameters to be raised in the table without this constant becoming the limit.
  return 256 * params.N * params.r;
}

/**
 * `node:util.promisify` cannot pick the options-taking overload of `scrypt`, so this wraps it by
 * hand rather than casting the promisified function into a shape it does not have.
 */
async function derive(password: string, salt: Buffer, params: ScryptParams): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password,
      salt,
      params.keylen,
      { N: params.N, r: params.r, p: params.p, maxmem: maxmemFor(params) },
      (error, derived) => (error ? reject(error) : resolve(derived)),
    );
  });
}

export async function hashPassword(
  password: string,
  params: ScryptParams = DEFAULT_SCRYPT_PARAMS,
): Promise<StoredCredential> {
  const salt = randomBytes(SALT_BYTES);
  const derived = await derive(password, salt, params);
  return {
    algorithm: 'scrypt',
    params,
    salt: salt.toString('base64'),
    hash: derived.toString('base64'),
  };
}

/**
 * Constant-time verification against a stored credential.
 *
 * Returns false rather than throwing for an unknown algorithm or unusable parameters: a row this
 * process cannot verify is a row whose owner cannot sign in, which is the same observable
 * outcome as a wrong password and does not tell a caller anything about the account.
 */
export async function verifyPassword(
  password: string,
  stored: {
    algorithm: string;
    params: ScryptParams | Record<string, unknown>;
    salt: string;
    hash: string;
  },
): Promise<boolean> {
  if (stored.algorithm !== 'scrypt') return false;

  const params = stored.params as ScryptParams;
  if (
    typeof params.N !== 'number' ||
    typeof params.r !== 'number' ||
    typeof params.p !== 'number' ||
    typeof params.keylen !== 'number'
  ) {
    return false;
  }

  const expected = Buffer.from(stored.hash, 'base64');
  if (expected.length !== params.keylen) return false;

  let derived: Buffer;
  try {
    derived = await derive(password, Buffer.from(stored.salt, 'base64'), params);
  } catch {
    return false;
  }

  return derived.length === expected.length && timingSafeEqual(derived, expected);
}
