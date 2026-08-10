import { z } from 'zod';
import { slugSchema, stateCategorySchema, uuidSchema } from './primitives.js';
import { facetKeySchema, facetValueSchema } from './facet.js';
import { stateKeySchema, workflowDefinitionSchema } from './workflow.js';

/**
 * The user-editable registry: workflows, node kinds, and the facet vocabulary.
 *
 * D1 and D2 together mean none of this is seeded with anything the studio has to live with, so
 * all three have to be editable through the API rather than only through a migration or a
 * template file. These are the request shapes for that; the read shapes (`Workflow`, `FacetKey`,
 * `FacetValue`) already exist and are not redefined here.
 */

export const nodeKindSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  /** NULL for core-supplied kinds; a plugin id otherwise. */
  plugin: z.string().nullable(),
  /** JSON Schema for `node.ext`. Reserved shape; nothing validates against it in M1. */
  extSchema: z.record(z.unknown()),
  /** The workflow a node of this kind gets unless the creator overrides it. */
  workflowId: uuidSchema,
});
export type NodeKind = z.infer<typeof nodeKindSchema>;

export const createNodeKindInputSchema = z.object({
  key: slugSchema,
  label: z.string().min(1),
  /** Either form is accepted; a key is what a human types. */
  workflowId: uuidSchema.optional(),
  workflowKey: slugSchema.optional(),
  extSchema: z.record(z.unknown()).optional(),
});
export type CreateNodeKindInput = z.infer<typeof createNodeKindInputSchema>;

/** A workflow is created from the same definition shape a template carries. */
export const createWorkflowInputSchema = workflowDefinitionSchema;
export type CreateWorkflowInput = z.infer<typeof createWorkflowInputSchema>;

/**
 * A workflow edit.
 *
 * `states` and `transitions` are whole-list replacements when present and untouched when absent.
 * Partial state edits were considered and rejected: a workflow is a small ordered list that a
 * client always has in full, and a merge protocol for it would be more code in every client than
 * it saves here. Removing a state that nodes still hold is refused by the database, and surfaces
 * as a `conflict`.
 */
export const updateWorkflowInputSchema = z.object({
  label: z.string().min(1).optional(),
  enforceTransitions: z.boolean().optional(),
  states: z
    .array(
      z.object({
        key: stateKeySchema,
        label: z.string().min(1),
        category: stateCategorySchema,
        color: z
          .string()
          .regex(/^#[0-9a-fA-F]{6}$/)
          .nullable()
          .optional(),
        isInitial: z.boolean().optional(),
      }),
    )
    .min(1)
    .optional(),
  transitions: z.array(z.tuple([stateKeySchema, stateKeySchema])).optional(),
});
export type UpdateWorkflowInput = z.infer<typeof updateWorkflowInputSchema>;

export const createFacetKeyInputSchema = z.object({
  key: z.string().min(1).max(64),
  description: z.string().max(500).optional(),
  multi: z.boolean().default(true),
  inheritable: z.boolean().default(true),
  values: z
    .array(z.union([z.string().min(1), z.object({ value: z.string().min(1), label: z.string() })]))
    .default([]),
});
export type CreateFacetKeyInput = z.infer<typeof createFacetKeyInputSchema>;

export const addFacetValuesInputSchema = z.object({
  values: z
    .array(z.union([z.string().min(1), z.object({ value: z.string().min(1), label: z.string() })]))
    .min(1),
});
export type AddFacetValuesInput = z.infer<typeof addFacetValuesInputSchema>;

/** One registry entry plus its enumerable values — what an agent reads before tagging anything. */
export const facetVocabularyEntrySchema = facetKeySchema.extend({
  values: z.array(facetValueSchema.omit({ key: true })),
});
export type FacetVocabularyEntry = z.infer<typeof facetVocabularyEntrySchema>;
