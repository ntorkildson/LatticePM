import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { idempotencyKey, type Database } from '@lattice/db';

/**
 * `Idempotency-Key` (§7.4).
 *
 * The contract a client can rely on:
 *
 *   1. First request with a key: the write runs, and its response is stored.
 *   2. Repeat with the same key and the same body: the stored response is replayed verbatim,
 *      with `Idempotency-Replay: true`. No second write happens.
 *   3. Repeat with the same key and a *different* body: `409`. Replaying the first response
 *      would silently swallow the second write, which is worse than refusing it.
 *   4. A request that failed leaves no claim, so retrying after a `409 conflict` or a `500`
 *      works normally.
 *
 * Why the two-step claim: the write and the record of the write cannot share a transaction.
 * `packages/core` owns its transaction boundaries — that is what makes a node, its channel, and
 * its event atomic — and the HTTP response does not exist until that transaction has committed.
 * So the key is claimed first, the write runs, and the response is attached afterwards.
 *
 * The failure window is a process that dies between committing the write and storing the
 * response. The claim is left behind, and the retry is refused with `409 in_progress` rather
 * than executed a second time. Refusing a retry is a message to a human; a duplicate subtree
 * move is silent corruption. The 24-hour expiry clears the row either way.
 */

export type IdempotencyOutcome =
  | { kind: 'proceed' }
  | { kind: 'replay'; status: number; body: unknown }
  | { kind: 'mismatch' }
  | { kind: 'in_progress' };

export function hashRequest(method: string, path: string, body: unknown): string {
  // The parsed body rather than the raw bytes: whitespace and key order are not semantics, and
  // a client that re-serialises its own object between attempts should still be recognised.
  return createHash('sha256')
    .update(`${method.toUpperCase()} ${path}\n${stableStringify(body)}`)
    .digest('hex');
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

export interface IdempotencyClaim {
  principalId: string;
  key: string;
  requestHash: string;
  method: string;
  path: string;
}

export async function claim(db: Database, input: IdempotencyClaim): Promise<IdempotencyOutcome> {
  // Expired rows are cleared lazily, on contact, rather than by a scheduled job. The table is
  // small, the query is by primary key, and a cron that has to exist for correctness is a cron
  // that will be missing in someone's deployment.
  await db
    .delete(idempotencyKey)
    .where(
      and(
        eq(idempotencyKey.principalId, input.principalId),
        eq(idempotencyKey.key, input.key),
        sql`${idempotencyKey.expiresAt} < now()`,
      ),
    );

  const inserted = await db
    .insert(idempotencyKey)
    .values({
      principalId: input.principalId,
      key: input.key,
      requestHash: input.requestHash,
      method: input.method,
      path: input.path,
      status: 'in_progress',
      expiresAt: sql`now() + interval '24 hours'`,
    })
    .onConflictDoNothing()
    .returning({ key: idempotencyKey.key });

  if (inserted.length > 0) return { kind: 'proceed' };

  const [existing] = await db
    .select()
    .from(idempotencyKey)
    .where(
      and(eq(idempotencyKey.principalId, input.principalId), eq(idempotencyKey.key, input.key)),
    )
    .limit(1);

  // Lost a race with a concurrent delete; treat it as first-in and let the caller retry.
  if (!existing) return { kind: 'proceed' };

  if (existing.requestHash !== input.requestHash) return { kind: 'mismatch' };
  if (existing.status === 'in_progress') return { kind: 'in_progress' };

  return {
    kind: 'replay',
    status: existing.responseStatus ?? 200,
    body: existing.responseBody,
  };
}

export async function complete(
  db: Database,
  input: { principalId: string; key: string; status: number; body: unknown },
): Promise<void> {
  await db
    .update(idempotencyKey)
    .set({
      status: 'completed',
      responseStatus: input.status,
      responseBody: input.body,
      completedAt: sql`now()`,
    })
    .where(
      and(eq(idempotencyKey.principalId, input.principalId), eq(idempotencyKey.key, input.key)),
    );
}

/** Release a claim whose write failed, so the same key can be retried. */
export async function release(
  db: Database,
  input: { principalId: string; key: string },
): Promise<void> {
  await db
    .delete(idempotencyKey)
    .where(
      and(
        eq(idempotencyKey.principalId, input.principalId),
        eq(idempotencyKey.key, input.key),
        eq(idempotencyKey.status, 'in_progress'),
      ),
    );
}
