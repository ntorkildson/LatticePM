import { z } from 'zod';
import { pathSchema, slugSchema } from './primitives.js';
import { stateKeySchema, workflowDefinitionSchema } from './workflow.js';

/**
 * Starter template format (D1).
 *
 * Everything here is optional. A template that only defines a facet vocabulary is valid; so is
 * one that only creates a tree. Nothing in Lattice requires a template ever to be applied, and
 * no template is applied by default.
 *
 * Paths in `nodes` are absolute and complete: a node's parent is whatever its path's prefix
 * names, and roots are simply single-segment paths. That means a template can define as many
 * roots as it likes, or none.
 */

export const templateFacetSchema = z.object({
  key: z.string().min(1),
  description: z.string().optional(),
  multi: z.boolean().default(true),
  inheritable: z.boolean().default(true),
  values: z
    .array(
      z.union([z.string(), z.object({ value: z.string().min(1), label: z.string().optional() })]),
    )
    .default([]),
});
export type TemplateFacet = z.infer<typeof templateFacetSchema>;

export const templateNodeKindSchema = z.object({
  key: slugSchema,
  label: z.string().min(1),
  /** Key of a workflow that already exists, or one this template defines. */
  workflow: slugSchema,
});
export type TemplateNodeKind = z.infer<typeof templateNodeKindSchema>;

export const templateNodeSchema = z.object({
  path: pathSchema,
  title: z.string().min(1),
  kind: z.string().min(1).default('area'),
  objective: z.string().optional(),
  state: stateKeySchema.optional(),
  /** `["discipline:art", "platform:switch"]` — each must resolve in the facet registry. */
  facets: z.array(z.string().regex(/^[^:]+:[^:]+$/)).default([]),
});
export type TemplateNode = z.infer<typeof templateNodeSchema>;

export const templateSchema = z.object({
  name: z.string().min(1),
  description: z.string().default(''),
  workflows: z.array(workflowDefinitionSchema).default([]),
  nodeKinds: z.array(templateNodeKindSchema).default([]),
  facets: z.array(templateFacetSchema).default([]),
  /** Applied in array order; a node's parent must appear before it. */
  nodes: z.array(templateNodeSchema).default([]),
});
export type Template = z.infer<typeof templateSchema>;
