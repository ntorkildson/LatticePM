import { randomBytes, timingSafeEqual } from 'node:crypto';
import { and, desc, eq, gt, isNotNull, isNull, lte, sql } from 'drizzle-orm';
import { invite, type Executor, type InviteRow } from '@lattice/db';
import type {
  CreateInviteInput,
  CreatedInvite,
  Invite,
  ListInvitesQuery,
  RevokeInviteInput,
} from '@lattice/schema';
import { authorize, type OperationContext } from './context.js';
import { appendEvent } from './events.js';
import { NotFoundError } from './errors.js';
import { hashToken } from './tokens.js';

/**
 * Invites: the only way to get an account after the first one.
 *
 * An invite is a bearer secret with a role attached, and the role is chosen by the admin who
 * minted it rather than by the person accepting — otherwise the mechanism is decorative. It is
 * stored the way every other secret in this codebase is stored: sha256 hex, plaintext returned
 * exactly once by the response that created it, and no read path anywhere that could grow a
 * token field (`inviteSchema` in @lattice/schema does not have one).
 *
 * FOUR REASONS AN INVITE CAN FAIL, AND THEY ARE ALL ONE MESSAGE. Unknown, expired, revoked, and
 * already accepted are reported to the person registering as a single "this invite cannot be
 * used" — an endpoint that is reachable without a credential and distinguishes them is an oracle
 * for guessing at tokens. An admin looking at `GET /invites` sees the real state; the person at
 * the door does not.
 *
 * ONE ACCOUNT PER INVITE is enforced by the database, not by the check below: 0004 has a partial
 * unique index on `accepted_principal_id`, and acceptance is an UPDATE with
 * `accepted_at IS NULL` in its WHERE clause. Two people racing the same link contend on that row
 * and exactly one of them wins. The service-level check exists to produce a readable message,
 * the same division of labour `createNode` uses for sibling slugs.
 *
 * There is no mail delivery. §7.5 wanted magic links; a link nobody can send is a link that does
 * not exist, so the token is handed over out of band and the UI that shows it once is the UI
 * that matches what this system can actually do.
 */

const INVITE_PREFIX = 'lti_';
const SECRET_BYTES = 32;

function toInvite(row: InviteRow): Invite {
  return {
    id: row.id,
    role: row.role,
    handleHint: row.handleHint,
    emailHint: row.emailHint,
    note: row.note,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    acceptedAt: row.acceptedAt,
    acceptedPrincipalId: row.acceptedPrincipalId,
  };
}

export async function createInvite(
  ctx: OperationContext,
  input: CreateInviteInput,
): Promise<CreatedInvite> {
  const { exec } = ctx;
  authorize(ctx, 'admin', null);

  const token = `${INVITE_PREFIX}${randomBytes(SECRET_BYTES).toString('base64url')}`;
  const expiresAt = new Date(Date.now() + input.expiresInDays * 24 * 60 * 60 * 1000);

  const [row] = await exec
    .insert(invite)
    .values({
      tokenHash: hashToken(token),
      role: input.role,
      handleHint: input.handleHint ?? null,
      emailHint: input.emailHint ?? null,
      note: input.note ?? null,
      createdBy: ctx.principal.id,
      expiresAt,
    })
    .returning();
  if (!row) throw new Error('invite insert returned no row');

  const created = toInvite(row);
  const eventSeq = await appendEvent(exec, {
    actorId: ctx.principal.id,
    // Auth events are not about a node. `grant.*` is the exception, and it names a subtree.
    nodeId: null,
    kind: 'invite.created',
    payload: {
      invite_id: created.id,
      role: created.role,
      handle_hint: created.handleHint,
      email_hint: created.emailHint,
      expires_at: created.expiresAt.toISOString(),
    },
  });

  return { invite: created, token, eventSeq };
}

export async function listInvites(
  ctx: OperationContext,
  query: ListInvitesQuery,
): Promise<Invite[]> {
  authorize(ctx, 'admin', null);

  const open = and(
    isNull(invite.revokedAt),
    isNull(invite.acceptedAt),
    gt(invite.expiresAt, sql`now()`),
  );
  const filters = {
    open,
    accepted: isNotNull(invite.acceptedAt),
    revoked: isNotNull(invite.revokedAt),
    expired: and(
      isNull(invite.revokedAt),
      isNull(invite.acceptedAt),
      lte(invite.expiresAt, sql`now()`),
    ),
    all: undefined,
  } as const;

  const rows = await ctx.exec
    .select()
    .from(invite)
    .where(filters[query.status])
    .orderBy(desc(invite.createdAt));
  return rows.map(toInvite);
}

export async function revokeInvite(
  ctx: OperationContext,
  input: RevokeInviteInput,
): Promise<{ invite: Invite; eventSeq: bigint }> {
  const { exec } = ctx;
  authorize(ctx, 'admin', null);

  const [row] = await exec
    .update(invite)
    .set({ revokedAt: sql`now()` })
    // Not `accepted_at IS NULL`: revoking an accepted invite would be a no-op that reads like it
    // removed somebody's account. Refusing it says so.
    .where(and(eq(invite.id, input.id), isNull(invite.revokedAt), isNull(invite.acceptedAt)))
    .returning();
  if (!row) {
    throw new NotFoundError(`no open invite ${input.id}`, { id: input.id });
  }

  const revoked = toInvite(row);
  const eventSeq = await appendEvent(exec, {
    actorId: ctx.principal.id,
    nodeId: null,
    kind: 'invite.revoked',
    payload: { invite_id: revoked.id, role: revoked.role },
  });

  return { invite: revoked, eventSeq };
}

/**
 * Find the live invite a presented token names, or null.
 *
 * Deliberately does NOT mark it accepted — `register` does that in the same transaction as the
 * principal insert, with `accepted_at IS NULL` in the WHERE clause, so the acceptance and the
 * account it created cannot come apart.
 */
export async function findLiveInvite(exec: Executor, token: string): Promise<InviteRow | null> {
  const presentedHash = hashToken(token);
  const [row] = await exec
    .select()
    .from(invite)
    .where(
      and(
        eq(invite.tokenHash, presentedHash),
        isNull(invite.revokedAt),
        isNull(invite.acceptedAt),
        gt(invite.expiresAt, sql`now()`),
      ),
    )
    .limit(1);

  if (!row) return null;
  const a = Buffer.from(presentedHash, 'hex');
  const b = Buffer.from(row.tokenHash, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  return row;
}

/**
 * Claim an invite for a principal. Returns false if somebody else got there first.
 *
 * The `accepted_at IS NULL` predicate is the actual mutual exclusion; two concurrent
 * registrations against one link both reach here and exactly one of them updates a row.
 */
export async function acceptInvite(
  exec: Executor,
  inviteId: string,
  principalId: string,
): Promise<Invite | null> {
  const [row] = await exec
    .update(invite)
    .set({ acceptedAt: sql`now()`, acceptedPrincipalId: principalId })
    .where(and(eq(invite.id, inviteId), isNull(invite.acceptedAt), isNull(invite.revokedAt)))
    .returning();
  return row === undefined ? null : toInvite(row);
}
