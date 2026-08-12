import { z } from 'zod';
import {
  nodeRefSchema,
  pathSchema,
  principalRoleSchema,
  principalSchema,
  queryFlagSchema,
  uuidSchema,
} from './primitives.js';

/**
 * The auth surface: registration, sessions, invites, roles, and per-subtree grants.
 *
 * This file is the contract, not the mechanism. Nothing here hashes anything, reads a cookie, or
 * decides whether an action is allowed — those are, respectively, `packages/core`'s credential
 * module, the HTTP adapter, and `packages/core/src/authorize.ts`. What is fixed here is the
 * vocabulary all three have to agree on, so that the auth backend, the chat backend, and the web
 * client can be built against it in parallel without discovering on integration day that they
 * each guessed a different field name.
 *
 * Three properties of the model are worth stating where the shapes are, because a reader arriving
 * at `registerInputSchema` will otherwise wonder why the invite token is optional:
 *
 *   1. Registration is invite-only, EXCEPT for the first account, which claims the instance and
 *      becomes its admin. `inviteToken` is therefore optional in the schema and required by the
 *      service in every case but that one — a distinction a Zod schema cannot express, because it
 *      depends on the state of a table. `GET /auth/status` is how a client knows which case it is
 *      in before it renders a form.
 *
 *   2. A password is a means, not the design. §7.5 wanted magic links and this milestone cut them
 *      because they need mail delivery, and an auth system that cannot let you in when SMTP is
 *      down is worse than one with a password field. The seam is deliberately narrow: everything
 *      downstream of sign-in reads a `session` and nothing else, so a magic link is a second way
 *      to mint one. When it lands, `loginInputSchema` gains a sibling and nothing else in this
 *      file changes.
 *
 *   3. A secret is returned exactly once, at mint time, and never appears in a read shape. The
 *      session token lives in an httpOnly cookie the client cannot read; an invite token comes
 *      back on the response that created it and never again. `sessionSchema` and `inviteSchema`
 *      have no token field at all, so there is no read path that could grow one by accident.
 *
 * NOT here, deliberately: anything about agent credentials. Path-scoped tokens and agents as
 * scoped principals are a later milestone, `api_token` is untouched, and adding an agent shape
 * to this file now would be designing that milestone from the wrong end.
 */

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

/**
 * A handle is the name a person signs in with and the name that appears on everything they wrote.
 *
 * Lowercase, because two handles differing only in case are two accounts a human would read as
 * one, and `principal.handle` is UNIQUE on the literal text. The existing studio handles —
 * `nate`, `inv-pm`, `mcp-agent`, `template-applier` — all satisfy this; the constraint is applied
 * to new registrations and does not retroactively invalidate a row.
 */
export const handleSchema = z
  .string()
  .min(2, 'a handle must be at least 2 characters')
  .max(39, 'a handle must be at most 39 characters')
  .regex(
    /^[a-z0-9][a-z0-9_-]*$/,
    'a handle is lowercase letters, digits, underscores, and hyphens, and must not start with a hyphen',
  );

/**
 * The minimum a NEW password must meet.
 *
 * Length and nothing else. Composition rules ("one digit, one symbol") measurably produce worse
 * passwords, and this system has no password reset flow to rescue somebody from a rule they
 * satisfied by adding `!` to the end. The upper bound exists so that a megabyte of text cannot be
 * fed to a deliberately slow key derivation function.
 */
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 256;

export const newPasswordSchema = z
  .string()
  .min(PASSWORD_MIN_LENGTH, `a password must be at least ${PASSWORD_MIN_LENGTH} characters`)
  .max(PASSWORD_MAX_LENGTH);

/** What is accepted when VERIFYING. Never the new-password rules: an old password is what it is. */
export const presentedPasswordSchema = z.string().min(1).max(PASSWORD_MAX_LENGTH);

/** An invite or session secret as presented. Opaque; the server compares hashes, never text. */
export const bearerSecretSchema = z.string().min(1).max(512);

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

/**
 * A session, as anyone but its holder sees it.
 *
 * No token, no hash. The list exists so a person can answer "what is signed in as me, and where
 * from" and act on the answer, which is why `userAgent` and `ip` are here — they are the only
 * things that make two rows distinguishable. Both are descriptive: nothing binds a session to an
 * address, because that signs people out when their phone changes cell.
 */
export const sessionSchema = z.object({
  id: uuidSchema,
  principalId: uuidSchema,
  createdAt: z.date(),
  lastSeenAt: z.date(),
  /** Absolute. A session that is never used still stops working. */
  expiresAt: z.date(),
  revokedAt: z.date().nullable(),
  userAgent: z.string().nullable(),
  /** Textual, as Postgres renders `inet`. Never parsed, never matched against. */
  ip: z.string().nullable(),
});
export type Session = z.infer<typeof sessionSchema>;

export const registerInputSchema = z.object({
  handle: handleSchema,
  displayName: z.string().min(1).max(200),
  password: newPasswordSchema,
  /**
   * Required unless nobody has claimed this instance yet. Optional here because "is this the
   * first account" is a fact about a table, not about the request — see the note at the top.
   */
  inviteToken: bearerSecretSchema.optional(),
});
export type RegisterInput = z.infer<typeof registerInputSchema>;

export const loginInputSchema = z.object({
  handle: handleSchema,
  password: presentedPasswordSchema,
});
export type LoginInput = z.infer<typeof loginInputSchema>;

/**
 * Sign out.
 *
 * `everywhere` is the "I lost my laptop" button. It is a field on logout rather than a separate
 * endpoint because it is the same intent at a different blast radius, and because a person who
 * needs it is not in a state to go looking for a second control.
 */
export const logoutInputSchema = z.object({
  everywhere: z.boolean().default(false),
});
export type LogoutInput = z.infer<typeof logoutInputSchema>;

/**
 * Change a password.
 *
 * The current password is required even though the caller is already authenticated: a session
 * left open on a machine somebody else can reach must not be enough to take the account.
 *
 * `revokeOtherSessions` defaults to true, because the ordinary reason to change a password is
 * that the old one may be known to somebody else, and leaving their session alive would make the
 * change ceremonial.
 */
export const changePasswordInputSchema = z.object({
  currentPassword: presentedPasswordSchema,
  newPassword: newPasswordSchema,
  revokeOtherSessions: z.boolean().default(true),
});
export type ChangePasswordInput = z.infer<typeof changePasswordInputSchema>;

export const revokeSessionInputSchema = z.object({ id: uuidSchema });
export type RevokeSessionInput = z.infer<typeof revokeSessionInputSchema>;

/**
 * Who am I, on what session.
 *
 * `session` is nullable because a principal can be authenticated without one: a bearer
 * `api_token` (which is how the CLI and the MCP server arrive) and dev mode both produce a real
 * principal and no session row. A client that assumed a session existed would break the two
 * surfaces that have worked since M1.
 */
export const authSessionSchema = z.object({
  principal: principalSchema,
  session: sessionSchema.nullable(),
});
export type AuthSession = z.infer<typeof authSessionSchema>;

/**
 * What an UNAUTHENTICATED caller may learn, so the sign-in screen can render the right form.
 *
 * Deliberately two booleans and nothing else. "Is there an account called nate" is not on it:
 * an unauthenticated endpoint that confirms a handle exists is a handle enumeration oracle, and
 * the studio gains nothing from it that the invite it was sent does not already say.
 */
export const authStatusSchema = z.object({
  /** False means the next registration takes the instance and needs no invite. */
  instanceClaimed: z.boolean(),
  /** True when the server runs with `LATTICE_AUTH_MODE=dev`; the client says so, loudly. */
  devMode: z.boolean(),
});
export type AuthStatus = z.infer<typeof authStatusSchema>;

// ---------------------------------------------------------------------------
// Invites
// ---------------------------------------------------------------------------

/**
 * An invite, without its token.
 *
 * `role` is decided by the admin who mints it and is not negotiable at acceptance — this is the
 * only place a non-admin's role is chosen, and letting the person accepting pick would make the
 * whole mechanism decorative.
 */
export const inviteSchema = z.object({
  id: uuidSchema,
  role: principalRoleSchema,
  /** Hints, not identity. Nothing verifies either; they make a list of twelve invites readable. */
  handleHint: z.string().nullable(),
  emailHint: z.string().nullable(),
  note: z.string().nullable(),
  createdBy: uuidSchema.nullable(),
  createdAt: z.date(),
  expiresAt: z.date(),
  revokedAt: z.date().nullable(),
  acceptedAt: z.date().nullable(),
  acceptedPrincipalId: uuidSchema.nullable(),
});
export type Invite = z.infer<typeof inviteSchema>;

export const INVITE_MAX_DAYS = 90;
export const INVITE_DEFAULT_DAYS = 14;

export const createInviteInputSchema = z.object({
  role: principalRoleSchema,
  handleHint: handleSchema.optional(),
  emailHint: z.string().email().max(320).optional(),
  note: z.string().max(500).optional(),
  /**
   * Days until it stops working. Expressed as a duration rather than an instant so a client does
   * not have to agree with the server about what time it is.
   */
  expiresInDays: z.number().int().min(1).max(INVITE_MAX_DAYS).default(INVITE_DEFAULT_DAYS),
});
export type CreateInviteInput = z.infer<typeof createInviteInputSchema>;

/**
 * The one response that carries an invite secret.
 *
 * There is no second way to read `token`. It is handed over out of band — Slack, a text message,
 * spoken aloud — because there is no mail infrastructure in this system, and a UI that cannot
 * re-display it is the UI that matches what the database can actually do.
 */
export const createdInviteSchema = z.object({
  invite: inviteSchema,
  /** Shown once. Nothing can recover it afterwards. */
  token: z.string().min(1),
  eventSeq: z.bigint(),
});
export type CreatedInvite = z.infer<typeof createdInviteSchema>;

export const inviteStatusSchema = z.enum(['open', 'accepted', 'revoked', 'expired', 'all']);
export type InviteStatus = z.infer<typeof inviteStatusSchema>;

/** Defaults to `open`, which is the only one an admin usually wants to look at. */
export const listInvitesQuerySchema = z.object({
  status: inviteStatusSchema.default('open'),
});
export type ListInvitesQuery = z.infer<typeof listInvitesQuerySchema>;

export const revokeInviteInputSchema = z.object({ id: uuidSchema });
export type RevokeInviteInput = z.infer<typeof revokeInviteInputSchema>;

// ---------------------------------------------------------------------------
// Principal management
// ---------------------------------------------------------------------------

/**
 * `GET /principals` stays unpaginated and stays inclusive of disabled accounts by default.
 *
 * That is not an oversight carried forward: the list is an assignee picker as much as it is an
 * admin screen, and a node assigned to someone who has since left still has to render who that
 * was. A client wanting only assignable people filters on `disabledAt`.
 *
 * `queryFlagSchema`, never `z.coerce.boolean()`: `Boolean('false')` is `true`, so under the
 * original spelling `includeDisabled=false` turned the flag ON — the exact opposite of the ask,
 * silently. Fixed in M2 phase 4 along with `includeRevoked` and `includeArchived`.
 */
export const listPrincipalsQuerySchema = z.object({
  includeDisabled: queryFlagSchema.default(true),
  role: principalRoleSchema.optional(),
});
export type ListPrincipalsQuery = z.infer<typeof listPrincipalsQuerySchema>;

export const setPrincipalRoleInputSchema = z.object({
  principalId: uuidSchema,
  role: principalRoleSchema,
});
export type SetPrincipalRoleInput = z.infer<typeof setPrincipalRoleInputSchema>;

/**
 * Disable or re-enable an account.
 *
 * Disable, never delete. `principal.id` is the author of every message and the actor on every
 * event, and deleting one would either orphan that history or rewrite it. Disabling is already
 * enforced twice — at the door in `verifyToken` and at the seam in `authorize()` — so it is the
 * operation that already works.
 */
export const setPrincipalDisabledInputSchema = z.object({
  principalId: uuidSchema,
  disabled: z.boolean(),
});
export type SetPrincipalDisabledInput = z.infer<typeof setPrincipalDisabledInputSchema>;

// ---------------------------------------------------------------------------
// Path grants
// ---------------------------------------------------------------------------

/**
 * The actions a grant can carry.
 *
 * A subset of `Action` in packages/core/src/authorize.ts, minus `read`. Read is not grantable
 * because read is not restricted: everyone authenticated reads everything, contractors included.
 * A grant therefore only ever ADDS capability, which is what keeps this free of a deny row and
 * of the precedence rule a deny row would need.
 */
export const GRANTABLE_ACTIONS = ['write', 'post', 'assign', 'admin'] as const;
export const grantableActionSchema = z.enum(GRANTABLE_ACTIONS);
export type GrantableAction = z.infer<typeof grantableActionSchema>;

export const pathGrantSchema = z.object({
  id: uuidSchema,
  principalId: uuidSchema,
  /** Identity. A grant follows the work, so it survives the subtree being moved. */
  nodeId: uuidSchema,
  /** The same subtree as an address. This is what the containment check reads. */
  path: pathSchema,
  actions: z.array(grantableActionSchema).min(1),
  note: z.string().nullable(),
  grantedBy: uuidSchema.nullable(),
  grantedAt: z.date(),
  revokedAt: z.date().nullable(),
});
export type PathGrant = z.infer<typeof pathGrantSchema>;

export const createPathGrantInputSchema = z.object({
  principalId: uuidSchema,
  /** The subtree root. The grant covers it and everything beneath it. */
  node: nodeRefSchema,
  actions: z.array(grantableActionSchema).min(1),
  note: z.string().max(500).optional(),
});
export type CreatePathGrantInput = z.infer<typeof createPathGrantInputSchema>;

export const revokePathGrantInputSchema = z.object({ id: uuidSchema });
export type RevokePathGrantInput = z.infer<typeof revokePathGrantInputSchema>;

export const listPathGrantsQuerySchema = z.object({
  /** Omit for every live grant on the instance — a short list, and an admin screen wants it. */
  principalId: uuidSchema.optional(),
  /** `queryFlagSchema`, never `z.coerce.boolean()` — see `listPrincipalsQuerySchema` above. */
  includeRevoked: queryFlagSchema.default(false),
});
export type ListPathGrantsQuery = z.infer<typeof listPathGrantsQuerySchema>;
