import { eq, sql } from 'drizzle-orm';
import {
  facetKey,
  facetValue,
  nodeKind,
  workflow,
  workflowState,
  workflowTransition,
  type Executor,
} from '@lattice/db';
import type { Principal, Template, WorkflowDefinition } from '@lattice/schema';
import { ValidationError } from './errors.js';
import { createNode, resolveNodeRef } from './nodes.js';
import { setFacet } from './facets.js';
import type { LatticeService } from './service.js';
import { pathParent } from './paths.js';

/**
 * Applying a starter template (D1).
 *
 * A template is data with no privileged status. Applying one goes through the ordinary
 * `createNode` path — same validation, same channel creation, same events — so a templated tree
 * and a hand-built one are indistinguishable afterwards, and a template cannot smuggle in a node
 * shape that a person could not have made.
 *
 * Idempotent by construction: registry rows that already exist are left alone rather than
 * overwritten, and nodes whose path already exists are skipped. Someone who applies a template
 * twice, or applies two overlapping templates, gets the union and no errors — which matters
 * because the alternative is a half-applied template and no way to tell how far it got.
 */

export interface ApplyTemplateResult {
  workflowsCreated: string[];
  nodeKindsCreated: string[];
  facetKeysCreated: string[];
  facetValuesCreated: number;
  nodesCreated: string[];
  nodesSkipped: string[];
}

async function applyWorkflowDefinition(
  exec: Executor,
  definition: WorkflowDefinition,
): Promise<boolean> {
  const [existing] = await exec
    .select({ id: workflow.id })
    .from(workflow)
    .where(eq(workflow.key, definition.key))
    .limit(1);
  if (existing) return false;

  const [created] = await exec
    .insert(workflow)
    .values({
      key: definition.key,
      label: definition.label,
      enforceTransitions: definition.enforceTransitions,
    })
    .returning({ id: workflow.id });
  if (!created) throw new Error('workflow insert returned no row');

  const initialKey = definition.initialState ?? definition.states[0]!.key;
  await exec.insert(workflowState).values(
    definition.states.map((state, index) => ({
      workflowId: created.id,
      key: state.key,
      label: state.label,
      category: state.category,
      color: state.color ?? null,
      position: index,
      isInitial: state.key === initialKey,
    })),
  );

  if (definition.transitions.length > 0) {
    await exec.insert(workflowTransition).values(
      definition.transitions.map(([fromState, toState]) => ({
        workflowId: created.id,
        fromState,
        toState,
      })),
    );
  }

  return true;
}

export async function applyTemplate(
  service: LatticeService,
  principal: Principal,
  template: Template,
): Promise<ApplyTemplateResult> {
  const result: ApplyTemplateResult = {
    workflowsCreated: [],
    nodeKindsCreated: [],
    facetKeysCreated: [],
    facetValuesCreated: 0,
    nodesCreated: [],
    nodesSkipped: [],
  };

  // Registry first, in one transaction: a template that defines a node kind and then fails
  // partway through its nodes should still leave a usable registry, but a half-written workflow
  // would leave nodes unable to resolve a state.
  await service.transaction(principal, async (ctx) => {
    for (const definition of template.workflows) {
      if (await applyWorkflowDefinition(ctx.exec, definition)) {
        result.workflowsCreated.push(definition.key);
      }
    }

    for (const kind of template.nodeKinds) {
      const [existing] = await ctx.exec
        .select({ key: nodeKind.key })
        .from(nodeKind)
        .where(eq(nodeKind.key, kind.key))
        .limit(1);
      if (existing) continue;

      const [wf] = await ctx.exec
        .select({ id: workflow.id })
        .from(workflow)
        .where(eq(workflow.key, kind.workflow))
        .limit(1);
      if (!wf) {
        throw new ValidationError(
          `template node kind '${kind.key}' references workflow '${kind.workflow}', which neither exists nor is defined by this template`,
          { nodeKind: kind.key, workflow: kind.workflow },
        );
      }

      await ctx.exec
        .insert(nodeKind)
        .values({ key: kind.key, label: kind.label, workflowId: wf.id });
      result.nodeKindsCreated.push(kind.key);
    }

    for (const facet of template.facets) {
      const inserted = await ctx.exec
        .insert(facetKey)
        .values({
          key: facet.key,
          multi: facet.multi,
          inheritable: facet.inheritable,
          description: facet.description ?? null,
        })
        .onConflictDoNothing()
        .returning({ key: facetKey.key });
      if (inserted.length > 0) result.facetKeysCreated.push(facet.key);

      if (facet.values.length > 0) {
        const rows = facet.values.map((v) =>
          typeof v === 'string'
            ? { key: facet.key, value: v, label: null }
            : { key: facet.key, value: v.value, label: v.label ?? null },
        );
        const added = await ctx.exec
          .insert(facetValue)
          .values(rows)
          .onConflictDoNothing()
          .returning({ value: facetValue.value });
        result.facetValuesCreated += added.length;
      }
    }
  });

  // Nodes one at a time, each in its own transaction. A template is a suggestion, and a single
  // bad entry should not roll back the twelve good ones that preceded it.
  for (const templateNode of template.nodes) {
    const parentPath = pathParent(templateNode.path);
    const slug = templateNode.path.slice(parentPath === null ? 0 : parentPath.length + 1);

    const created = await service.transaction(principal, async (ctx) => {
      const existing = await ctx.exec.execute<{ id: string }>(
        sql`SELECT id FROM node WHERE path = ${templateNode.path}::ltree LIMIT 1`,
      );
      if (existing.rows.length > 0) return null;

      const parent = parentPath === null ? undefined : { path: parentPath };
      if (parent !== undefined) {
        // Fails loudly rather than silently creating a second root when a template lists a
        // child before its parent.
        await resolveNodeRef(ctx.exec, parent);
      }

      const node = await createNode(ctx, {
        parent,
        title: templateNode.title,
        slug,
        kind: templateNode.kind,
        objective: templateNode.objective,
        state: templateNode.state,
      });

      for (const facet of templateNode.facets) {
        const separator = facet.indexOf(':');
        await setFacet(ctx, {
          node: { id: node.node.id },
          key: facet.slice(0, separator),
          value: facet.slice(separator + 1),
          negated: false,
        });
      }

      return node;
    });

    if (created === null) {
      result.nodesSkipped.push(templateNode.path);
    } else {
      result.nodesCreated.push(created.node.path);
    }
  }

  return result;
}
