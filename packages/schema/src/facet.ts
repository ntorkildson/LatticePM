import { z } from 'zod';
import { nodeRefSchema, pathSchema, uuidSchema } from './primitives.js';

/**
 * Facets carry *aspect* (§1). They are registry-controlled so values are enumerable: an agent
 * asks "what platforms exist" and gets a list instead of inventing `platform:Switch`,
 * `platform:switch`, and `platform:nintendo-switch` across three weeks.
 *
 * Two different things are modelled here and it matters which one a caller is holding.
 *
 * A `NodeFacet` is an *authored row*: an assertion somebody made on one node, possibly a negation.
 * A node's *effective* facets are `node.facetsResolved` — inherited from its ancestors, plus its
 * own, minus its own negations — resolved by trigger since migration 0007 (§12) and the thing
 * `facet:` matches against on both the SQL and the client-side path.
 *
 * `resolvedFacetSchema` below is the join of the two: the effective set, with each value carrying
 * where it came from, so a reader can tell "this node is `discipline:art`" apart from "an ancestor
 * says so and this node has not disagreed".
 */

export const facetKeySchema = z.object({
  key: z.string().min(1),
  valueType: z.string().min(1),
  multi: z.boolean(),
  inheritable: z.boolean(),
  description: z.string().nullable(),
});
export type FacetKey = z.infer<typeof facetKeySchema>;

export const facetValueSchema = z.object({
  key: z.string().min(1),
  value: z.string().min(1),
  label: z.string().nullable(),
});
export type FacetValue = z.infer<typeof facetValueSchema>;

export const nodeFacetSchema = z.object({
  nodeId: uuidSchema,
  key: z.string().min(1),
  value: z.string().min(1),
  /** An explicit "this subtree does not carry the value my parent set". */
  negated: z.boolean(),
  setBy: uuidSchema.nullable(),
  setAt: z.date(),
});
export type NodeFacet = z.infer<typeof nodeFacetSchema>;

/**
 * How a value came to apply to a node.
 *
 * Three states, and the third is not a variant of the second. `negated` is a row this node
 * authored saying it does *not* carry a value one of its ancestors set — it is an authored
 * assertion that happens to subtract, so it is reported rather than hidden. A reader that only
 * shows the effective set filters it out; a reader showing somebody what this node says about
 * itself must not.
 */
export const facetOriginSchema = z.enum(['authored', 'inherited', 'negated']);
export type FacetOrigin = z.infer<typeof facetOriginSchema>;

/**
 * The ancestor a value was inherited from.
 *
 * Identity *and* address *and* title, all three, because the only useful thing a reader can do
 * with "inherited" is go and look at where the decision was made — and a link needs the id, a
 * breadcrumb needs the path, and a human needs the title.
 *
 * It names the *nearest* ancestor that authored the value and still carries it, which is not
 * always the highest one: an area may set `discipline:art`, a feature beneath it negate that, and
 * a task beneath *that* set it again. The task's children inherit from the task.
 */
export const facetSourceSchema = z.object({
  id: uuidSchema,
  path: pathSchema,
  title: z.string(),
});
export type FacetSource = z.infer<typeof facetSourceSchema>;

/**
 * A facet as it applies to one node: the effective set, plus this node's own negations, with
 * every entry saying where it came from.
 *
 * A superset of `NodeFacet` rather than a separate shape, so that everything true of an authored
 * row stays true here — `key`, `value`, `negated`, and `setBy` mean exactly what they meant.
 * `nodeId` is the node being asked about, not the ancestor; `source` carries the ancestor.
 *
 * `setBy` and `setAt` describe the authoring row wherever it lives, so an inherited value reports
 * who tagged the ancestor and when. They are nullable together with `source`: resolution
 * guarantees that every inherited value has an authoring ancestor, and if that invariant were
 * ever broken this reports "inherited, source unknown" instead of failing the request.
 */
export const resolvedFacetSchema = nodeFacetSchema.extend({
  origin: facetOriginSchema,
  source: facetSourceSchema.nullable(),
  setAt: z.date().nullable(),
});
export type ResolvedFacet = z.infer<typeof resolvedFacetSchema>;

export const setFacetInputSchema = z.object({
  node: nodeRefSchema,
  key: z.string().min(1),
  value: z.string().min(1),
  negated: z.boolean().default(false),
});
export type SetFacetInput = z.infer<typeof setFacetInputSchema>;

export const removeFacetInputSchema = z.object({
  node: nodeRefSchema,
  key: z.string().min(1),
  value: z.string().min(1),
});
export type RemoveFacetInput = z.infer<typeof removeFacetInputSchema>;
