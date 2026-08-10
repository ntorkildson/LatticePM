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

export const principalKindSchema = z.enum(['human', 'agent', 'service']);
export type PrincipalKind = z.infer<typeof principalKindSchema>;

export const principalSchema = z.object({
  id: uuidSchema,
  kind: principalKindSchema,
  handle: z.string().min(1),
  displayName: z.string().min(1),
  createdAt: z.date(),
  disabledAt: z.date().nullable(),
});
export type Principal = z.infer<typeof principalSchema>;
