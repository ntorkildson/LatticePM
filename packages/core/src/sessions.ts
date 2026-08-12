import { randomBytes, timingSafeEqual } from 'node:crypto';
import { and, desc, eq, gt, isNull, ne, sql } from 'drizzle-orm';
import { session, type Executor, type SessionRow } from '@lattice/db';
import type { Principal, Session } from '@lattice/schema';
import { getPrincipal } from './principals.js';
import { hashToken } from './tokens.js';

/**
 * Server-side sessions: the credential a human holds, as opposed to the one a program holds.
 *
 * This is `tokens.ts` again on purpose, and the resemblance is load-bearing. Same secret shape
 * (an opaque high-entropy string with a short readable prefix), same storage (sha256 hex, never
 * the plaintext), same constant-time compare, same throttled `last_seen_at` write, same
 * result-not-exception return so each adapter phrases its own refusal. Two credential types that
 * behaved differently at the door would be two sets of expiry and revocation rules to keep in
 * step, and the second one always drifts.
 *
 * WHAT IS DIFFERENT FROM `api_token`, AND WHY:
 *
 *   - `expires_at` is NOT NULL. An `api_token` may live forever because a person deliberately
 *     minted it and can revoke it from a list they are looking at; a session is created as a side
 *     effect of typing a password on a machine that may not be yours, so it has to stop on its
 *     own.
 *   - It carries `user_agent` and `ip`, descriptively. Nothing is ever matched against them —
 *     binding a session to an address signs people out when their phone changes cell. They exist
 *     so a person reading "what is signed in as me" can tell two rows apart.
 *   - There is no `scope`. Sessions are a human's whole identity; narrowing belongs to the agent
 *     credentials of a later milestone.
 *
 * SESSIONS AND BEARER TOKENS ARE BOTH VALID AT THE SAME DOOR. An adapter tries whichever it was
 * given. Nothing here supersedes `verifyToken`, and the MCP server — which has no cookies —
 * keeps working unchanged.
 */

const SESSION_PREFIX = 'lts_';
const SECRET_BYTES = 32;

/**
 * How long a session lives without being renewed.
 *
 * Thirty days, absolute, and not extended by use. A sliding window would mean a machine that is
 * used daily never signs out, which is the case the expiry exists for.
 */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** How stale `last_seen_at` is allowed to get. The same minute `verifyToken` uses. */
const LAST_SEEN_THROTTLE = sql`interval '1 minute'`;

export function toSession(row: SessionRow): Session {
  return {
    id: row.id,
    principalId: row.principalId,
    createdAt: row.createdAt,
    lastSeenAt: row.lastSeenAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    userAgent: row.userAgent,
    ip: row.ip,
  };
}

export interface IssuedSession {
  /** Shown once, to the cookie writer. Nothing can recover it afterwards. */
  token: string;
  session: Session;
}

export interface IssueSessionInput {
  principalId: string;
  /** Truncated on the way in; a header is attacker-controlled and this column is for reading. */
  userAgent?: string | null;
  ip?: string | null;
  ttlMs?: number;
}

const USER_AGENT_MAX = 400;

export async function issueSession(
  exec: Executor,
  input: IssueSessionInput,
): Promise<IssuedSession> {
  const token = `${SESSION_PREFIX}${randomBytes(SECRET_BYTES).toString('base64url')}`;
  const ttl = input.ttlMs ?? SESSION_TTL_MS;

  const [row] = await exec
    .insert(session)
    .values({
      principalId: input.principalId,
      tokenHash: hashToken(token),
      expiresAt: new Date(Date.now() + ttl),
      userAgent:
        input.userAgent === undefined || input.userAgent === null
          ? null
          : input.userAgent.slice(0, USER_AGENT_MAX),
      // `inet` rejects anything that is not an address, and a proxy can put a hostname or a list
      // in `x-forwarded-for`. Storing null beats failing a login over a decorative column.
      ip: isStorableIp(input.ip) ? input.ip : null,
    })
    .returning();
  if (!row) throw new Error('session insert returned no row');

  return { token, session: toSession(row) };
}

/** Rough, on purpose: enough to keep `inet` from rejecting an insert, not an address validator. */
function isStorableIp(value: string | null | undefined): value is string {
  if (value === undefined || value === null || value === '') return false;
  return /^[0-9.]+$/.test(value) || /^[0-9a-fA-F:.]+$/.test(value);
}

/**
 * Why a session did not resolve to a usable principal.
 *
 * `unknown` covers unknown, revoked, and expired together, exactly as `TokenRejection` does: a
 * refusal that distinguishes them tells whoever is holding a stolen cookie which of the three
 * they have.
 */
export type SessionVerification =
  | { ok: true; principal: Principal; session: Session }
  | { ok: false; reason: 'unknown' }
  | { ok: false; reason: 'disabled'; principal: Principal };

function hashesMatch(presented: string, stored: string): boolean {
  const a = Buffer.from(presented, 'hex');
  const b = Buffer.from(stored, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Resolve a presented session secret to the principal it belongs to.
 *
 * The shape of `verifyToken`, for the reasons in that file: a result rather than a throw, because
 * "unauthenticated" is a transport word and the HTTP adapter owes a 401 with its own envelope.
 */
export async function verifySession(exec: Executor, token: string): Promise<SessionVerification> {
  const presentedHash = hashToken(token);
  const [row] = await exec
    .select()
    .from(session)
    .where(
      and(
        eq(session.tokenHash, presentedHash),
        isNull(session.revokedAt),
        gt(session.expiresAt, sql`now()`),
      ),
    )
    .limit(1);

  if (!row || !hashesMatch(presentedHash, row.tokenHash)) return { ok: false, reason: 'unknown' };

  await exec
    .update(session)
    .set({ lastSeenAt: sql`now()` })
    .where(and(eq(session.id, row.id), sql`${session.lastSeenAt} < now() - ${LAST_SEEN_THROTTLE}`));

  const principal = await getPrincipal(exec, row.principalId);
  // Refused at the door as well as by `authorize`, so a disabled account's open laptop stops
  // working without waiting for a service method to be called.
  if (principal.disabledAt !== null) return { ok: false, reason: 'disabled', principal };
  return { ok: true, principal, session: toSession(row) };
}

/** Revoke one session. Returns false when it was already revoked or never existed. */
export async function revokeSession(exec: Executor, id: string): Promise<boolean> {
  const revoked = await exec
    .update(session)
    .set({ revokedAt: sql`now()` })
    .where(and(eq(session.id, id), isNull(session.revokedAt)))
    .returning({ id: session.id });
  return revoked.length > 0;
}

/** Revoke every live session a principal has, optionally sparing one. Returns how many. */
export async function revokeSessionsFor(
  exec: Executor,
  principalId: string,
  options: { exceptId?: string } = {},
): Promise<number> {
  const conditions = [eq(session.principalId, principalId), isNull(session.revokedAt)];
  if (options.exceptId !== undefined) conditions.push(ne(session.id, options.exceptId));

  const revoked = await exec
    .update(session)
    .set({ revokedAt: sql`now()` })
    .where(and(...conditions))
    .returning({ id: session.id });
  return revoked.length;
}

/**
 * A principal's sessions, newest first.
 *
 * Live ones only by default. A revoked session is not something a person can act on, and a list
 * that fills with them stops being read — which is the failure mode for the one screen whose
 * whole job is to make an unfamiliar row stand out.
 */
export async function listSessions(
  exec: Executor,
  principalId: string,
  options: { includeRevoked?: boolean } = {},
): Promise<Session[]> {
  const conditions = [eq(session.principalId, principalId)];
  if (options.includeRevoked !== true) {
    conditions.push(isNull(session.revokedAt));
    conditions.push(gt(session.expiresAt, sql`now()`));
  }

  const rows = await exec
    .select()
    .from(session)
    .where(and(...conditions))
    .orderBy(desc(session.createdAt));
  return rows.map(toSession);
}

/** One session by id, scoped to its owner. Null when it is not theirs — never "not found". */
export async function getOwnSession(
  exec: Executor,
  principalId: string,
  id: string,
): Promise<Session | null> {
  const [row] = await exec
    .select()
    .from(session)
    .where(and(eq(session.id, id), eq(session.principalId, principalId)))
    .limit(1);
  return row === undefined ? null : toSession(row);
}
