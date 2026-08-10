/**
 * Query keys, in one file.
 *
 * Live invalidation reaches into the cache from outside the component that filled it, so the key
 * shapes are shared vocabulary rather than string literals scattered through hooks. `['children',
 * id]` in particular is matched by prefix — `invalidateQueries({ queryKey: ['children'] })` hits
 * every loaded level — so the first element is load-bearing.
 */
export const queryKeys = {
  me: () => ['me'] as const,
  principals: () => ['principals'] as const,
  roots: () => ['roots'] as const,
  children: (nodeId: string) => ['children', nodeId] as const,
  node: (ref: string) => ['node', ref] as const,
  edges: (nodeId: string) => ['edges', nodeId] as const,
  facets: (nodeId: string) => ['facets', nodeId] as const,
  events: (nodeId: string) => ['events', nodeId] as const,
  workflows: () => ['workflows'] as const,
  nodeKinds: () => ['nodeKinds'] as const,
  facetVocabulary: () => ['facetVocabulary'] as const,
};
