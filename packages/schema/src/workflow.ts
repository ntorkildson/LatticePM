import { z } from 'zod';
import { slugSchema, stateCategorySchema, uuidSchema } from './primitives.js';

/**
 * Workflows.
 *
 * A workflow is a named, user-editable state machine. Nothing in the codebase knows the name of
 * any particular state — `approved`, `merged`, and `locked` are rows, not identifiers in
 * TypeScript. The only fixed vocabulary is `StateCategory`.
 *
 * A node's workflow is resolved from its `node_kind` at creation time and may be overridden
 * per node. It is then stored on the node (`node.workflow_id`) rather than re-resolved on every
 * read, so that re-pointing a kind at a different workflow later cannot silently invalidate the
 * states of nodes that already exist.
 */

/** A state key, e.g. `first_pass`. Same character rules as a path segment, lowercase by convention. */
export const stateKeySchema = slugSchema;

export const workflowStateSchema = z.object({
  key: stateKeySchema,
  label: z.string().min(1),
  category: stateCategorySchema,
  /** Optional display colour, `#rrggbb`. Presentation only; no logic reads it. */
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, 'color must be a #rrggbb hex string')
    .nullable()
    .optional(),
  /** Zero-based position in the ordered state list. */
  position: z.number().int().min(0),
  /** The state a node enters when it is created under this workflow. Exactly one per workflow. */
  isInitial: z.boolean(),
});
export type WorkflowState = z.infer<typeof workflowStateSchema>;

export const workflowTransitionSchema = z.object({
  fromState: stateKeySchema,
  toState: stateKeySchema,
});
export type WorkflowTransition = z.infer<typeof workflowTransitionSchema>;

export const workflowSchema = z.object({
  id: uuidSchema,
  key: slugSchema,
  label: z.string().min(1),
  /**
   * When false (the default, and the M1 posture), the transition list is recorded but not
   * enforced: any state in the workflow may follow any other. Studios discover their real
   * transition graph by using the tool, and a workflow that fights them on day one gets
   * abandoned. Turn this on per workflow once the graph has settled.
   */
  enforceTransitions: z.boolean(),
  /** NULL for core-supplied workflows; a plugin id otherwise. */
  plugin: z.string().nullable(),
  states: z.array(workflowStateSchema).min(1),
  transitions: z.array(workflowTransitionSchema),
});
export type Workflow = z.infer<typeof workflowSchema>;

/** Shape of a workflow definition as it appears in seed data and template JSON files. */
export const workflowDefinitionSchema = z
  .object({
    key: slugSchema,
    label: z.string().min(1),
    enforceTransitions: z.boolean().default(false),
    states: z
      .array(
        z.object({
          key: stateKeySchema,
          label: z.string().min(1),
          category: stateCategorySchema,
          color: z
            .string()
            .regex(/^#[0-9a-fA-F]{6}$/)
            .optional(),
        }),
      )
      .min(1),
    /** Optional; `[from, to]` pairs. Only meaningful when `enforceTransitions` is true. */
    transitions: z.array(z.tuple([stateKeySchema, stateKeySchema])).default([]),
    /** Defaults to the first state in the list. */
    initialState: stateKeySchema.optional(),
  })
  .superRefine((wf, ctx) => {
    const keys = new Set(wf.states.map((s) => s.key));
    if (keys.size !== wf.states.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'workflow state keys must be unique' });
    }
    if (wf.initialState !== undefined && !keys.has(wf.initialState)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `initialState '${wf.initialState}' is not one of this workflow's states`,
      });
    }
    for (const [from, to] of wf.transitions) {
      if (!keys.has(from) || !keys.has(to)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `transition ${from} -> ${to} references a state not in this workflow`,
        });
      }
    }
  });
export type WorkflowDefinition = z.infer<typeof workflowDefinitionSchema>;
