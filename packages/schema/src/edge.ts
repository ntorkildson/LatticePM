import { z } from 'zod';
import { nodeRefSchema, uuidSchema } from './primitives.js';

/**
 * Edges carry *dependency* (§1, §4). They are an overlay graph on the tree and live entirely
 * outside it: moving a node never touches an edge, because edges reference UUIDs.
 */
export const EDGE_KINDS = [
  'blocks',
  'relates-to',
  'duplicates',
  'implements',
  'derived-from',
  'references',
] as const;
export const edgeKindSchema = z.enum(EDGE_KINDS);
export type EdgeKind = z.infer<typeof edgeKindSchema>;

/**
 * `blocks` is the one edge kind that must stay acyclic: a cycle there is always a data-entry
 * error and always produces an unschedulable set. The others may cycle freely, because
 * `relates-to` and `references` really are symmetric in practice.
 */
export const ACYCLIC_EDGE_KINDS = ['blocks'] as const satisfies readonly EdgeKind[];

export const edgeSchema = z.object({
  id: uuidSchema,
  kind: edgeKindSchema,
  srcId: uuidSchema,
  dstId: uuidSchema,
  note: z.string().nullable(),
  createdBy: uuidSchema.nullable(),
  createdAt: z.date(),
});
export type Edge = z.infer<typeof edgeSchema>;

/** `src` blocks `dst`: `dst` cannot proceed until `src` is resolved. */
export const createEdgeInputSchema = z.object({
  kind: edgeKindSchema,
  src: nodeRefSchema,
  dst: nodeRefSchema,
  note: z.string().max(2000).optional(),
});
export type CreateEdgeInput = z.infer<typeof createEdgeInputSchema>;
