import { and, count, eq, isNull, ne, sql } from 'drizzle-orm';
import {
  instanceClaim,
  principal as principalTable,
  principalCredential,
  type Executor,
} from '@lattice/db';
import type {
  ChangePasswordInput,
  LoginInput,
  LogoutInput,
  Principal,
  RegisterInput,
  Session,
  SetPrincipalDisabledInput,
  SetPrincipalRoleInput,
} from '@lattice/schema';
import { authorize, type OperationContext } from './context.js';
import {
  ConflictError,
  NotFoundError,
  PG_ERRCODE,
  ValidationError,
  pgErrorCode,
} from './errors.js';
import { appendEvent } from './events.js';
import { acceptInvite, findLiveInvite } from './invites.js';
import { hashPassword, verifyPassword } from './passwords.js';
import { createPrincipal, getPrincipal } from './principals.js';
import {
  issueSession,
  listSessions,
  revokeSession,
  revokeSessionsFor,
  getOwnSession,
} from './sessions.js';

/**
 * Accounts: registration, sign-in, and the administrative half of who exists.
 *
 * The rules that are worth stating where they are enforced, because each of them is the kind of
 * thing a later edit quietly undoes:
 *
 * THE FIRST ACCOUNT CLAIMS THE INSTANCE. With `instance_claim` empty, registration needs no
 * invite and the account it creates is an admin. That is an `INSERT ... ON CONFLICT (id) DO
 * NOTHING RETURNING`, and it is the ONLY thing standing between two concurrent first
 * registrations and two admins. Do not replace it with a `SELECT count(*)` and a branch: two
 * transactions both read zero, both insert, and the constraint catches one of them in a way the
 * code did not expect. Here the loser gets zero rows back, throws, and its whole transaction —
 * principal, credential, session — rolls away. The principal row is created before the claim is
 * attempted because `claimed_by` is a NOT NULL foreign key; that ordering is why the rollback is
 * doing real work rather than being belt and braces.
 *
 * REGISTRATION AND LOGIN TAKE AN `Executor`, NOT AN `OperationContext`. Every other operation in
 * this package authorizes first, and these two cannot: there is no actor yet. That asymmetry is
 * deliberate and visible in the signature so nobody adds an `authorize` call to make them look
 * like their neighbours. Everything downstream of them — logout, password change, session list,
 * and the whole administrative half — does take a context and does authorize.
 *
 * A FAILED LOGIN SAYS ONE THING. Unknown handle, wrong password, and an account with no
 * credential row are one answer, because the alternative is a handle enumeration oracle on the
 * one endpoint that is reachable without a credential. A DISABLED account is told so — that is
 * not a secret worth keeping from somebody who already typed the right password, and the
 * alternative is a person filing a bug about a password that "stopped working".
 *
 * NOTHING HERE RETURNS A HASH. `principal_credential` is read in exactly one place, by
 * `verifyPassword`, and the row does not leave this file.
 */

// ---------------------------------------------------------------------------
// Brute-force throttling
// ---------------------------------------------------------------------------

/**
 * A per-handle attempt limiter.
 *
 * IN-PROCESS, NOT DISTRIBUTED. It is a `Map` on a `LatticeService` instance: two server processes
 * behind a load balancer each get their own budget, and a restart clears it. That is a real
 * limitation and it is the right trade for this system — the alternative is a Redis dependency
 * for a studio of a dozen people — but if this ever runs more than one replica, this is the
 * object to move behind a shared store, and the interface below is what to keep.
 *
 * Keyed on the handle rather than the address: an address is what a proxy rewrites and what a
 * botnet has thousands of, and the thing being protected is an account. The cost is that
 * somebody can lock a colleague out of signing in for a minute at a time by guessing at their
 * handle, which is annoying and recoverable, whereas an unbounded guessing budget is not.
 */
export const LOGIN_MAX_ATTEMPTS = 5;
export const LOGIN_LOCKOUT_MS = 60_000;
const THROTTLE_WINDOW_MS = 15 * 60_000;
const THROTTLE_MAX_ENTRIES = 4096;

interface AttemptRecord {
  failures: number;
  firstFailureAt: number;
  lockedUntil: number;
}

export class LoginThrottle {
  readonly #attempts = new Map<string, AttemptRecord>();

  constructor(
    private readonly maxAttempts: number = LOGIN_MAX_ATTEMPTS,
    private readonly lockoutMs: number = LOGIN_LOCKOUT_MS,
  ) {}

  /** Milliseconds left on a lockout, or 0 when the handle may try. */
  retryAfterMs(handle: string, now: number = Date.now()): number {
    const record = this.#attempts.get(handle);
    if (record === undefined) return 0;
    if (record.lockedUntil > now) return record.lockedUntil - now;
    if (now - record.firstFailureAt > THROTTLE_WINDOW_MS) {
      this.#attempts.delete(handle);
      return 0;
    }
    return 0;
  }

  recordFailure(handle: string, now: number = Date.now()): void {
    this.#prune(now);
    const existing = this.#attempts.get(handle);
    if (existing === undefined || now - existing.firstFailureAt > THROTTLE_WINDOW_MS) {
      this.#attempts.set(handle, { failures: 1, firstFailureAt: now, lockedUntil: 0 });
      return;
    }
    existing.failures += 1;
    if (existing.failures >= this.maxAttempts) {
      existing.lockedUntil = now + this.lockoutMs;
      existing.failures = 0;
      existing.firstFailureAt = now;
    }
  }

  recordSuccess(handle: string): void {
    this.#attempts.delete(handle);
  }

  /**
   * Drop entries nobody is contending for.
   *
   * Without this the map is an unbounded allocation keyed on attacker-supplied strings, which is
   * a memory exhaustion bug wearing a rate limiter's clothes.
   */
  #prune(now: number): void {
    if (this.#attempts.size < THROTTLE_MAX_ENTRIES) return;
    for (const [handle, record] of this.#attempts) {
      if (record.lockedUntil <= now && now - record.firstFailureAt > THROTTLE_WINDOW_MS) {
        this.#attempts.delete(handle);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

export interface SessionMeta {
  userAgent?: string | null;
  ip?: string | null;
}

export interface RegisteredPrincipal {
  principal: Principal;
  /** True when this registration took an unclaimed instance and the admin role with it. */
  claimedInstance: boolean;
  session: Session;
  /** The session secret, for the adapter's cookie. Returned once; never stored in plaintext. */
  sessionToken: string;
  eventSeq: bigint;
}

export async function isInstanceClaimed(exec: Executor): Promise<boolean> {
  const [row] = await exec.select({ n: count() }).from(instanceClaim);
  return (row?.n ?? 0) > 0;
}

/**
 * Create an account and sign it in, in one transaction.
 *
 * Everything or nothing: the principal, its credential, the invite's acceptance (or the instance
 * claim), the `principal.registered` event, and the session. A half-registered account — a
 * principal with no credential, an invite marked accepted by somebody who does not exist — is
 * the kind of state nothing else in this system knows how to repair.
 */
export async function registerPrincipal(
  exec: Executor,
  input: RegisterInput,
  meta: SessionMeta = {},
): Promise<RegisteredPrincipal> {
  const claimAttempt = input.inviteToken === undefined;

  let role: 'admin' | 'member' | 'contractor';
  let inviteId: string | null = null;

  if (claimAttempt) {
    role = 'admin';
  } else {
    const found = await findLiveInvite(exec, input.inviteToken!);
    if (found === null) {
      // One message for unknown, expired, revoked, and already accepted. See the header.
      throw new ValidationError('this invite cannot be used; ask for a new one');
    }
    role = found.role;
    inviteId = found.id;
  }

  let created: Principal;
  try {
    created = await createPrincipal(exec, {
      kind: 'human',
      handle: input.handle,
      displayName: input.displayName,
      role,
    });
  } catch (error) {
    if (pgErrorCode(error) === PG_ERRCODE.uniqueViolation) {
      throw new ConflictError(`the handle '${input.handle}' is taken`, { handle: input.handle });
    }
    throw error;
  }

  if (claimAttempt) {
    const claimed = await exec.execute(sql`
      INSERT INTO instance_claim (claimed_by) VALUES (${created.id}::uuid)
      ON CONFLICT (id) DO NOTHING
      RETURNING claimed_by
    `);
    if (claimed.rows.length === 0) {
      // Somebody else claimed it, possibly microseconds ago. Throwing rolls the principal back.
      throw new ValidationError(
        'this instance has already been claimed; registration requires an invite token',
      );
    }
  } else {
    const accepted = await acceptInvite(exec, inviteId!, created.id);
    if (accepted === null) {
      throw new ConflictError('this invite has already been used');
    }
  }

  const credential = await hashPassword(input.password);
  await exec.insert(principalCredential).values({
    principalId: created.id,
    algorithm: credential.algorithm,
    params: credential.params,
    salt: credential.salt,
    hash: credential.hash,
  });

  const eventSeq = await appendEvent(exec, {
    // Attributed to the person who registered. There is nobody else it could be attributed to,
    // and an event log where accounts appear with a null actor is a log with a hole in it.
    actorId: created.id,
    nodeId: null,
    kind: 'principal.registered',
    payload: {
      principal_id: created.id,
      handle: created.handle,
      kind: created.kind,
      role: created.role,
      via: claimAttempt ? 'instance_claim' : 'invite',
      invite_id: inviteId,
    },
  });

  if (inviteId !== null) {
    await appendEvent(exec, {
      actorId: created.id,
      nodeId: null,
      kind: 'invite.accepted',
      payload: {
        invite_id: inviteId,
        role: created.role,
        principal_id: created.id,
        handle: created.handle,
      },
    });
  }

  const issued = await issueSession(exec, { principalId: created.id, ...meta });

  return {
    principal: created,
    claimedInstance: claimAttempt,
    session: issued.session,
    sessionToken: issued.token,
    eventSeq,
  };
}

// ---------------------------------------------------------------------------
// Sign in and out
// ---------------------------------------------------------------------------

export type LoginResult =
  | { ok: true; principal: Principal; session: Session; sessionToken: string }
  | { ok: false; reason: 'invalid_credentials' }
  | { ok: false; reason: 'disabled'; principal: Principal }
  | { ok: false; reason: 'throttled'; retryAfterMs: number };

/**
 * Verify a handle and password and open a session.
 *
 * A result rather than a throw, for the reason `verifyToken` gives: "unauthenticated" is a
 * transport word, and the adapter owes its own refusal — a 401 with an envelope here, a line on
 * stderr somewhere else.
 */
export async function login(
  exec: Executor,
  input: LoginInput,
  throttle: LoginThrottle,
  meta: SessionMeta = {},
): Promise<LoginResult> {
  const retryAfterMs = throttle.retryAfterMs(input.handle);
  if (retryAfterMs > 0) return { ok: false, reason: 'throttled', retryAfterMs };

  const [row] = await exec
    .select({
      id: principalTable.id,
      kind: principalTable.kind,
      handle: principalTable.handle,
      displayName: principalTable.displayName,
      role: principalTable.role,
      createdAt: principalTable.createdAt,
      disabledAt: principalTable.disabledAt,
      algorithm: principalCredential.algorithm,
      params: principalCredential.params,
      salt: principalCredential.salt,
      hash: principalCredential.hash,
    })
    .from(principalTable)
    .leftJoin(principalCredential, eq(principalCredential.principalId, principalTable.id))
    .where(eq(principalTable.handle, input.handle))
    .limit(1);

  const stored =
    row === undefined || row.algorithm === null || row.salt === null || row.hash === null
      ? null
      : { algorithm: row.algorithm, params: row.params ?? {}, salt: row.salt, hash: row.hash };

  // Hash even when there is no credential to compare against, so that "no such handle" and
  // "wrong password" take the same wall-clock time. The dummy verification is thrown away.
  const matched =
    stored === null
      ? await verifyPassword(input.password, DUMMY_CREDENTIAL)
      : await verifyPassword(input.password, stored);

  if (stored === null || !matched) {
    throttle.recordFailure(input.handle);
    return { ok: false, reason: 'invalid_credentials' };
  }

  const principal: Principal = {
    id: row!.id,
    kind: row!.kind,
    handle: row!.handle,
    displayName: row!.displayName,
    role: row!.role,
    createdAt: row!.createdAt,
    disabledAt: row!.disabledAt,
  };

  if (principal.disabledAt !== null) {
    // Not counted as a failed attempt: the password was right, and locking the account out on
    // top of disabling it would only confuse whoever re-enables them.
    return { ok: false, reason: 'disabled', principal };
  }

  throttle.recordSuccess(input.handle);
  const issued = await issueSession(exec, { principalId: principal.id, ...meta });
  return { ok: true, principal, session: issued.session, sessionToken: issued.token };
}

/**
 * A credential-shaped constant to compare against when no credential exists.
 *
 * Its parameters are the defaults, so an unknown handle costs the same scrypt work a known one
 * does. Nothing can be signed in with it: the hash is 32 zero bytes, and no password derives to
 * that under a random salt.
 */
const DUMMY_CREDENTIAL = {
  algorithm: 'scrypt',
  params: { N: 32768, r: 8, p: 1, keylen: 32 },
  salt: Buffer.alloc(16).toString('base64'),
  hash: Buffer.alloc(32).toString('base64'),
};

/**
 * Sign out. `everywhere` is the "I lost my laptop" button.
 *
 * Takes the current session id because a bearer-token caller has none: logging out of a
 * credential that is not a session is a no-op on sessions, and `everywhere` still does the right
 * thing for a person who is holding both.
 */
export async function logout(
  ctx: OperationContext,
  input: LogoutInput,
  currentSessionId: string | null,
): Promise<{ revoked: number }> {
  // "Are you a principal in good standing" — the weakest check there is, and the one that carries
  // the disabled rule. Not a claim that a read is happening.
  authorize(ctx, 'read', null);

  if (input.everywhere) {
    const revoked = await revokeSessionsFor(ctx.exec, ctx.principal.id);
    return { revoked };
  }
  if (currentSessionId === null) return { revoked: 0 };
  return { revoked: (await revokeSession(ctx.exec, currentSessionId)) ? 1 : 0 };
}

export async function listOwnSessions(ctx: OperationContext): Promise<Session[]> {
  authorize(ctx, 'read', null);
  return listSessions(ctx.exec, ctx.principal.id);
}

/**
 * Revoke one of your own sessions.
 *
 * Scoped to the caller, so the id is not a handle on anybody else's session. A session that is
 * not yours is reported as not found rather than as forbidden — the distinction would confirm
 * that the id names a real session.
 */
export async function revokeOwnSession(
  ctx: OperationContext,
  id: string,
): Promise<{ revoked: boolean }> {
  authorize(ctx, 'read', null);
  const owned = await getOwnSession(ctx.exec, ctx.principal.id, id);
  if (owned === null) throw new NotFoundError(`no session ${id}`, { id });
  return { revoked: await revokeSession(ctx.exec, id) };
}

/**
 * Change your own password.
 *
 * The current password is required even though the caller is authenticated: a session left open
 * on a machine somebody else can reach must not be enough to take the account.
 */
export async function changePassword(
  ctx: OperationContext,
  input: ChangePasswordInput,
  currentSessionId: string | null,
): Promise<{ sessionsRevoked: number }> {
  authorize(ctx, 'read', null);

  const [row] = await ctx.exec
    .select()
    .from(principalCredential)
    .where(eq(principalCredential.principalId, ctx.principal.id))
    .limit(1);

  if (!row || !(await verifyPassword(input.currentPassword, row))) {
    throw new ValidationError('the current password is incorrect');
  }

  const credential = await hashPassword(input.newPassword);
  await ctx.exec
    .update(principalCredential)
    .set({
      algorithm: credential.algorithm,
      params: credential.params,
      salt: credential.salt,
      hash: credential.hash,
      updatedAt: sql`now()`,
    })
    .where(eq(principalCredential.principalId, ctx.principal.id));

  const sessionsRevoked = input.revokeOtherSessions
    ? await revokeSessionsFor(ctx.exec, ctx.principal.id, {
        ...(currentSessionId === null ? {} : { exceptId: currentSessionId }),
      })
    : 0;

  // No event. A password change is not a fact about the studio's work, and the event log is
  // readable by every principal — "nate changed his password at 14:03" is an invitation.
  return { sessionsRevoked };
}

// ---------------------------------------------------------------------------
// Administration
// ---------------------------------------------------------------------------

async function countOtherLiveAdmins(exec: Executor, exceptId: string): Promise<number> {
  const [row] = await exec
    .select({ n: count() })
    .from(principalTable)
    .where(
      and(
        eq(principalTable.role, 'admin'),
        isNull(principalTable.disabledAt),
        ne(principalTable.id, exceptId),
      ),
    );
  return row?.n ?? 0;
}

/**
 * Change somebody's role.
 *
 * Refuses to remove the last admin. That is not paternalism: `principal.role` is the only thing
 * that grants `admin`, there is no root account and no console, and an instance with no admin
 * cannot invite one — the recovery is a SQL prompt, and a UI whose worst button leads there is a
 * badly built UI.
 */
export async function setPrincipalRole(
  ctx: OperationContext,
  input: SetPrincipalRoleInput,
): Promise<{ principal: Principal; eventSeq: bigint }> {
  const { exec } = ctx;
  authorize(ctx, 'admin', null);

  const subject = await getPrincipal(exec, input.principalId);
  if (subject.role === input.role) {
    return { principal: subject, eventSeq: 0n };
  }

  if (subject.role === 'admin' && (await countOtherLiveAdmins(exec, subject.id)) === 0) {
    throw new ValidationError(
      `'${subject.handle}' is the only admin; promote somebody else before changing this role`,
      { principalId: subject.id },
    );
  }

  const [row] = await exec
    .update(principalTable)
    .set({ role: input.role })
    .where(eq(principalTable.id, subject.id))
    .returning();
  if (!row) throw new NotFoundError(`principal ${subject.id} not found`, { id: subject.id });

  const eventSeq = await appendEvent(exec, {
    actorId: ctx.principal.id,
    nodeId: null,
    kind: 'principal.role.changed',
    payload: {
      principal_id: subject.id,
      handle: subject.handle,
      from_role: subject.role,
      to_role: input.role,
    },
  });

  return { principal: { ...subject, role: input.role }, eventSeq };
}

/**
 * Disable or re-enable an account.
 *
 * Disabling revokes every live session in the same transaction, because an account that is
 * disabled and still has a browser tab talking to the API is not disabled. Bearer tokens are
 * deliberately left alone: `verifyToken` already refuses a disabled principal, and revoking an
 * agent's token as a side effect of disabling a human would be a surprise on re-enable.
 *
 * Disable, never delete. `principal.id` is the author of every message and the actor on every
 * event; deleting one would orphan that history or rewrite it.
 */
export async function setPrincipalDisabled(
  ctx: OperationContext,
  input: SetPrincipalDisabledInput,
): Promise<{ principal: Principal; sessionsRevoked: number; eventSeq: bigint }> {
  const { exec } = ctx;
  authorize(ctx, 'admin', null);

  const subject = await getPrincipal(exec, input.principalId);

  if (input.disabled && subject.id === ctx.principal.id) {
    throw new ValidationError('you cannot disable your own account', { principalId: subject.id });
  }
  if (
    input.disabled &&
    subject.role === 'admin' &&
    (await countOtherLiveAdmins(exec, subject.id)) === 0
  ) {
    throw new ValidationError(
      `'${subject.handle}' is the only admin; promote somebody else before disabling them`,
      { principalId: subject.id },
    );
  }

  const alreadyInTargetState = (subject.disabledAt !== null) === input.disabled;
  if (alreadyInTargetState) {
    return { principal: subject, sessionsRevoked: 0, eventSeq: 0n };
  }

  const [row] = await exec
    .update(principalTable)
    .set({ disabledAt: input.disabled ? sql`now()` : null })
    .where(eq(principalTable.id, subject.id))
    .returning();
  if (!row) throw new NotFoundError(`principal ${subject.id} not found`, { id: subject.id });

  const sessionsRevoked = input.disabled ? await revokeSessionsFor(exec, subject.id) : 0;

  const eventSeq = await appendEvent(exec, {
    actorId: ctx.principal.id,
    nodeId: null,
    kind: input.disabled ? 'principal.disabled' : 'principal.enabled',
    payload: {
      principal_id: subject.id,
      handle: subject.handle,
      sessions_revoked: sessionsRevoked,
    },
  });

  return {
    principal: { ...subject, disabledAt: row.disabledAt },
    sessionsRevoked,
    eventSeq,
  };
}
