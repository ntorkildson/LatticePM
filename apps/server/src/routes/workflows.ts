import { z } from 'zod';
import {
  addFacetValuesInputSchema,
  createFacetKeyInputSchema,
  createNodeKindInputSchema,
  createWorkflowInputSchema,
  facetVocabularyEntrySchema,
  facetVocabularyWireSchema,
  nodeKindListWireSchema,
  nodeKindSchema,
  updateWorkflowInputSchema,
  uuidSchema,
  workflowListWireSchema,
  workflowSchema,
} from '@lattice/schema';
import type { Router } from '../http/route.js';

const idParams = z.object({ id: z.string().min(1) });
const keyParams = z.object({ key: z.string().min(1) });

/**
 * Workflows, node kinds, and the facet vocabulary.
 *
 * These endpoints exist because of D1 and D2: the taxonomy, the state machines, and the facet
 * vocabulary are the studio's, not ours. A tool whose states can only be changed by editing a
 * migration has, in practice, fixed states — and fixed states were the thing the studio
 * rejected.
 */
export function registerWorkflowRoutes(router: Router): void {
  router.add(
    {
      method: 'GET',
      url: '/workflows',
      operationId: 'listWorkflows',
      summary: 'List workflows',
      description:
        'Every workflow with its ordered states and its transition list. A client renders state pickers and badges from this; nothing in the codebase knows any state key by name.',
      tags: ['workflows'],
      responses: [{ status: 200, schema: workflowListWireSchema, description: 'All workflows.' }],
      errors: [401, 403],
    },
    async ({ principal, deps }) => {
      const workflows = await deps.service.listWorkflows(principal);
      return { body: { workflows } };
    },
  );

  router.add(
    {
      method: 'POST',
      url: '/workflows',
      operationId: 'createWorkflow',
      summary: 'Create a workflow',
      description:
        'Every state maps to one of the five fixed categories — `open`, `active`, `blocked`, `done`, `dropped` — which is what makes cross-discipline rollups and `is:open` mean anything. `enforceTransitions` defaults to false: a workflow that rejects moves on day one gets worked around rather than corrected.',
      tags: ['workflows'],
      body: createWorkflowInputSchema,
      responses: [{ status: 201, schema: workflowSchema, description: 'The created workflow.' }],
      errors: [400, 401, 403, 409],
      idempotent: true,
    },
    async ({ body, principal, deps }) => {
      const workflow = await deps.service.createWorkflow(principal, body);
      return { status: 201, body: workflow };
    },
  );

  router.add(
    {
      method: 'GET',
      url: '/workflows/:id',
      operationId: 'getWorkflow',
      summary: 'Get a workflow',
      description: '`id` is a UUID or a workflow key such as `art-asset`.',
      tags: ['workflows'],
      params: idParams,
      responses: [{ status: 200, schema: workflowSchema, description: 'The workflow.' }],
      errors: [400, 401, 403, 404],
    },
    async ({ params, principal, deps }) => {
      const workflow = uuidSchema.safeParse(params.id).success
        ? await deps.service.getWorkflow(principal, params.id)
        : await deps.service.getWorkflowByKey(principal, params.id);
      return { body: workflow };
    },
  );

  router.add(
    {
      method: 'PATCH',
      url: '/workflows/:id',
      operationId: 'updateWorkflow',
      summary: 'Update a workflow',
      description:
        '`states` and `transitions` are whole-list replacements when present. Removing a state that nodes are still in is refused with `409`: the database will not let a node hold a state its workflow does not define, and that guarantee is worth more than the convenience of a cascading edit.',
      tags: ['workflows'],
      params: z.object({ id: uuidSchema }),
      body: updateWorkflowInputSchema,
      responses: [{ status: 200, schema: workflowSchema, description: 'The updated workflow.' }],
      errors: [400, 401, 403, 404, 409],
      idempotent: true,
    },
    async ({ params, body, principal, deps }) => {
      const workflow = await deps.service.updateWorkflow(principal, params.id, body);
      return { body: workflow };
    },
  );

  // -------------------------------------------------------------------------
  // Node kinds
  // -------------------------------------------------------------------------

  router.add(
    {
      method: 'GET',
      url: '/node-kinds',
      operationId: 'listNodeKinds',
      summary: 'List node kinds',
      description:
        'A node kind names a sort of work and points at the workflow its states come from. `createNode` needs one, so this is the call that tells a client what it may pass.',
      tags: ['registry'],
      responses: [{ status: 200, schema: nodeKindListWireSchema, description: 'All node kinds.' }],
      errors: [401, 403],
    },
    async ({ principal, deps }) => {
      const nodeKinds = await deps.service.listNodeKinds(principal);
      return { body: { nodeKinds } };
    },
  );

  router.add(
    {
      method: 'POST',
      url: '/node-kinds',
      operationId: 'createNodeKind',
      summary: 'Create a node kind',
      tags: ['registry'],
      body: createNodeKindInputSchema,
      responses: [{ status: 201, schema: nodeKindSchema, description: 'The created kind.' }],
      errors: [400, 401, 403, 404, 409],
      idempotent: true,
    },
    async ({ body, principal, deps }) => {
      const nodeKind = await deps.service.createNodeKind(principal, body);
      return { status: 201, body: nodeKind };
    },
  );

  // -------------------------------------------------------------------------
  // Facet vocabulary
  // -------------------------------------------------------------------------

  router.add(
    {
      method: 'GET',
      url: '/facet-keys',
      operationId: 'listFacetVocabulary',
      summary: 'List the facet vocabulary',
      description:
        'Keys with their enumerable values. This is the call an agent makes before tagging anything, and the reason facets are registry-controlled: without it the same idea gets filed as `discipline:art`, `discipline:Art`, and `discipline:artwork` inside a week.',
      tags: ['facets'],
      responses: [
        { status: 200, schema: facetVocabularyWireSchema, description: 'The whole vocabulary.' },
      ],
      errors: [401, 403],
    },
    async ({ principal, deps }) => {
      const facets = await deps.service.listFacetVocabulary(principal);
      return { body: { facets } };
    },
  );

  router.add(
    {
      method: 'POST',
      url: '/facet-keys',
      operationId: 'createFacetKey',
      summary: 'Register a facet key',
      description: 'No vocabulary is seeded by migration (D1); this is how one comes into being.',
      tags: ['facets'],
      body: createFacetKeyInputSchema,
      responses: [
        { status: 201, schema: facetVocabularyEntrySchema, description: 'The registered key.' },
      ],
      errors: [400, 401, 403, 409],
      idempotent: true,
    },
    async ({ body, principal, deps }) => {
      const entry = await deps.service.createFacetKey(principal, body);
      return { status: 201, body: entry };
    },
  );

  router.add(
    {
      method: 'POST',
      url: '/facet-keys/:key/values',
      operationId: 'addFacetValues',
      summary: 'Add values to a facet key',
      description: 'Idempotent by value: re-adding an existing value updates its label.',
      tags: ['facets'],
      params: keyParams,
      body: addFacetValuesInputSchema,
      responses: [
        { status: 200, schema: facetVocabularyEntrySchema, description: 'The key and its values.' },
      ],
      errors: [400, 401, 403, 404],
      idempotent: true,
    },
    async ({ params, body, principal, deps }) => {
      const entry = await deps.service.addFacetValues(principal, params.key, body);
      return { body: entry };
    },
  );
}
