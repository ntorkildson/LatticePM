import { z } from 'zod';

/**
 * The FIXED set of state categories.
 *
 * Workflows are user-defined (see `workflow.ts`) and their state keys are whatever the studio
 * wants: `blockout`, `in_review`, `awaiting_vo`. Every such state maps to exactly one category
 * from this list, and that mapping is the only thing the rest of the system is allowed to
 * reason about generically.
 *
 * This is what makes cross-discipline querying possible. "is it still live" has to mean
 * something when an art node is in `first_pass` and an engineering node is in `in_review`; the
 * literal state keys have nothing in common, the categories do. Progress rollups over a subtree
 * use categories only, never literal states, because a subtree spans disciplines by
 * construction.
 *
 * Do not add to this list without understanding that every rollup, filter, and badge in every
 * client is a consumer of it.
 */
export const STATE_CATEGORIES = ['open', 'active', 'blocked', 'done', 'dropped'] as const;
export const stateCategorySchema = z.enum(STATE_CATEGORIES);
export type StateCategory = z.infer<typeof stateCategorySchema>;

/**
 * Categories that `is:live` matches: work that has not left the board.
 *
 * Not `is:open`. `open` is one of the five categories above, and the query language resolves
 * `is:<category>` to that category and nothing else — a filter named after a category that
 * matched a different set would be a trap that costs somebody an afternoon. The design doc's
 * §6.4 sketch writes `is:open` for "not done, not dropped"; that meaning is spelled `is:live`
 * here, and this constant is its single definition. See `packages/search/README.md`.
 */
export const LIVE_CATEGORIES = [
  'open',
  'active',
  'blocked',
] as const satisfies readonly StateCategory[];

/** Categories that `is:done` matches — i.e. work that has left the board. */
export const CLOSED_CATEGORIES = ['done', 'dropped'] as const satisfies readonly StateCategory[];

export const uuidSchema = z.string().uuid();
export type Uuid = z.infer<typeof uuidSchema>;

/**
 * A single path segment.
 *
 * Constrained to what a Postgres `ltree` label accepts (alphanumerics, underscore, hyphen)
 * with the extra rule that it may not start with a hyphen, so a segment can never be confused
 * with a negation in the query language of §6.4. Length is capped well under the ltree label
 * limit; a 64-character path segment is a design smell, not a capacity problem.
 *
 * Casing is deliberately not enforced. §3 recommends PascalCase and that recommendation stays
 * in the docs — the schema refuses to legislate a naming style the studio may not want.
 */
export const SLUG_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;
export const SLUG_MAX_LENGTH = 63;

export const slugSchema = z
  .string()
  .min(1, 'slug must not be empty')
  .max(SLUG_MAX_LENGTH, `slug must be at most ${SLUG_MAX_LENGTH} characters`)
  .regex(
    SLUG_PATTERN,
    'slug must contain only letters, digits, underscores, and hyphens, and must not start with a hyphen',
  );

/** A dot-separated path, e.g. `Inventory.UI.IconSet`. At least one segment. */
export const pathSchema = z
  .string()
  .min(1)
  .refine(
    (value) => value.split('.').every((segment) => slugSchema.safeParse(segment).success),
    'path segments must be valid slugs separated by dots',
  );

/**
 * A node reference accepted anywhere the API takes "a node": a UUID or a path.
 *
 * Paths may be stale — resolution walks `path_alias` (§2, §7.3) — which is why every reference
 * that is stored durably uses the UUID form.
 */
export const nodeRefSchema = z.union([
  z.object({ id: uuidSchema }),
  z.object({ path: pathSchema }),
]);
export type NodeRef = z.infer<typeof nodeRefSchema>;

/**
 * A boolean that arrives as query-string text.
 *
 * NOT `z.coerce.boolean()`, and the difference is a live bug rather than a nicety:
 * `z.coerce.boolean()` is `Boolean(value)`, and `Boolean('false')` is `true`. Every
 * `?includeDeleted=false` a client sends in good faith would turn the flag ON — the exact
 * opposite of what was asked for, silently, with a 200.
 *
 * So the accepted forms are enumerated. A real boolean passes through, because the same schema
 * parses a plain JS object when a service method is called directly; anything else is a 400,
 * which is a better answer to `?includeDeleted=yes` than guessing what half the callers meant.
 */
export const queryFlagSchema = z
  .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
  .transform((value) => (typeof value === 'boolean' ? value : value === 'true' || value === '1'));

export const principalKindSchema = z.enum(['human', 'agent', 'service']);
export type PrincipalKind = z.infer<typeof principalKindSchema>;

/**
 * The FIXED set of roles.
 *
 * `kind` and `role` are two different questions and they are deliberately two columns. `kind`
 * says what sort of thing a principal is — human, agent, service — and is what attribution and
 * the §8.5 proposal gate read. `role` says what it may do. Collapsing them would make
 * "contractor" a kind, which would mean an agent could never be one, and the milestone after
 * this one is precisely about agents holding narrowed capability.
 *
 * Unlike workflow states (D2), this list is not studio vocabulary: `authorize()` branches on it,
 * and a role the studio could invent would be a role the authorizer could have no opinion about.
 *
 *   admin       everything a member can do, plus `admin` actions — registry edits, invites,
 *               principal management.
 *   member      read, write, post, and assign everywhere. The default and the common case.
 *   contractor  read everywhere and post everywhere; write and assign only under a subtree
 *               explicitly granted to them (`path_grant`). Full read is deliberate and is the
 *               standing position at the top of packages/core/src/authorize.ts: a model that
 *               hides parts of the tree from teammates costs more in confusion than it protects.
 */
export const PRINCIPAL_ROLES = ['admin', 'member', 'contractor'] as const;
export const principalRoleSchema = z.enum(PRINCIPAL_ROLES);
export type PrincipalRole = z.infer<typeof principalRoleSchema>;

export const principalSchema = z.object({
  id: uuidSchema,
  kind: principalKindSchema,
  handle: z.string().min(1),
  displayName: z.string().min(1),
  /**
   * Carried on the principal itself, not looked up per check. Every service call already holds a
   * `Principal`, so an authorizer that had to query for the role would add a round trip to every
   * method in `packages/core`.
   */
  role: principalRoleSchema,
  createdAt: z.date(),
  disabledAt: z.date().nullable(),
});
export type Principal = z.infer<typeof principalSchema>;
