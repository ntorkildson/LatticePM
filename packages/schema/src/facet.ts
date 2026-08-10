import { z } from 'zod';
import { nodeRefSchema, uuidSchema } from './primitives.js';

/**
 * Facets carry *aspect* (§1). They are registry-controlled so values are enumerable: an agent
 * asks "what platforms exist" and gets a list instead of inventing `platform:Switch`,
 * `platform:switch`, and `platform:nintendo-switch` across three weeks.
 *
 * M1 stores authored facet rows including negations. Inheritance resolution into
 * `node.facets_resolved` is M2 (§12); the column exists and is always `{}` for now.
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
