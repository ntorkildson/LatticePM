import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpDeps } from '../deps.js';

/**
 * `lattice://registry` — the vocabulary of this installation.
 *
 * THE MOST IMPORTANT RESOURCE ON THIS SERVER. Everything a node can *be* is user-defined:
 * workflows and their states (D2), node kinds, and the facet vocabulary (D1). None of it is in
 * the code, none of it is guessable, and none of it is the same between two studios.
 *
 * Without this, an agent invents. It writes `discipline:artwork` on Monday, `discipline:Art` on
 * Tuesday, and `state: "in progress"` on a workflow whose state is `in_progress`. The facet
 * writes are rejected — `setFacet` validates against the registry — but every invented value an
 * agent *tries* is a round trip wasted, and every one that a permissive path lets through is a
 * permanent hole in every query anyone writes afterwards (§8.3).
 *
 * It is a resource and not a tool because it is a document: stable between edits, worth reading
 * once at the start of a session and caching. Tools are for actions and for queries whose answer
 * changes as work happens.
 */
export function registerRegistryResource(server: McpServer, deps: McpDeps): void {
  server.registerResource(
    'registry',
    'lattice://registry',
    {
      title: 'Workflows, node kinds, and facet vocabulary',
      description:
        'The vocabulary of this Lattice: every workflow with its states and their categories, ' +
        'every node kind and the workflow it uses, and every facet key with its allowed values. ' +
        'All of it is defined by the studio, not by Lattice. Read this before creating a node, ' +
        'setting a state, or writing a facet: values outside it do not exist and will be rejected.',
      mimeType: 'application/json',
    },
    async (uri) => {
      const { service, caller } = deps;
      const [workflows, kinds, facets] = await Promise.all([
        service.listWorkflows(caller),
        service.listNodeKinds(caller),
        service.listFacetVocabulary(caller),
      ]);

      const workflowById = new Map(workflows.map((workflow) => [workflow.id, workflow.key]));

      const payload = {
        note:
          'Everything here is user-defined. State categories are the only fixed vocabulary: ' +
          'open, active, blocked, done, dropped. Every state maps to exactly one, and rollups ' +
          'and is:/state: filters use categories so that work in different disciplines can be ' +
          'counted together.',
        stateCategories: ['open', 'active', 'blocked', 'done', 'dropped'],
        // Said here rather than only in the tool description, because this is the document an
        // agent reads to CHOOSE a state, and the category is what decides whether the choice
        // executes or becomes a proposal. Learning that by being refused costs a turn.
        agentGatedCategories: {
          categories: ['done', 'dropped'],
          note:
            'For an agent principal, moving a node INTO a state in one of these categories is ' +
            'refused and recorded as a proposal for a human to approve (§8.5). Taking work off ' +
            'the board is the destructive half; putting it back on is not, so every other ' +
            'transition applies immediately. The category decides, never the state key.',
        },
        workflows: workflows.map((workflow) => ({
          key: workflow.key,
          label: workflow.label,
          /** When false the transition graph is recorded but not enforced. */
          enforceTransitions: workflow.enforceTransitions,
          states: workflow.states.map((state) => ({
            key: state.key,
            label: state.label,
            category: state.category,
            ...(state.isInitial ? { initial: true } : {}),
          })),
          ...(workflow.enforceTransitions
            ? {
                transitions: workflow.transitions.map(
                  (transition) => `${transition.fromState} -> ${transition.toState}`,
                ),
              }
            : {}),
        })),
        nodeKinds: kinds.map((kind) => ({
          key: kind.key,
          label: kind.label,
          workflow: workflowById.get(kind.workflowId) ?? kind.workflowId,
          ...(kind.plugin === null ? {} : { plugin: kind.plugin }),
        })),
        facets:
          facets.length === 0
            ? {
                note:
                  'No facet vocabulary is registered yet. Facets are how cross-cutting aspects ' +
                  '(discipline, platform, milestone, risk) are expressed without duplicating ' +
                  'branches of the tree. Registering values is a deliberate act by the studio.',
                keys: [],
              }
            : {
                keys: facets.map((facet) => ({
                  key: facet.key,
                  ...(facet.description === null ? {} : { description: facet.description }),
                  multi: facet.multi,
                  inheritable: facet.inheritable,
                  values: facet.values.map((value) => value.value),
                })),
              },
      };

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(payload),
          },
        ],
      };
    },
  );
}
