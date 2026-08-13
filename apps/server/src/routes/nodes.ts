import { z } from 'zod';
import {
  archivedNodesWireSchema,
  createNodeInputSchema,
  createdNodeWireSchema,
  encodeNode,
  encodeNodeFacet,
  encodeResolvedFacet,
  eventAckWireSchema,
  facetChangeWireSchema,
  facetListWireSchema,
  moveNodeBodySchema,
  movedNodeWireSchema,
  nodeListWireSchema,
  patchNodeInputSchema,
  patchedNodeWireSchema,
  removeFacetInputSchema,
  renameNodeInputSchema,
  resolvedNodeWireSchema,
  setFacetInputSchema,
  subtreeWireSchema,
  unarchivedNodesWireSchema,
  edgeListWireSchema,
  encodeEdge,
  encodeNodeBrief,
  listEdgesQuerySchema,
  nodeBriefWireSchema,
} from '@lattice/schema';
import type { MovedNode } from '@lattice/core';
import { nodeRefFromParam } from '../http/refs.js';
import type { Router } from '../http/route.js';

const refParams = z.object({ ref: z.string().min(1) });
const wildcardParams = z.object({ '*': z.string().min(1) });

const includeArchivedQuery = z.object({
  includeArchived: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});

/** The brief's two caps and the archived toggle. Same clamps `getNodeBrief` applies. */
const briefQuery = z.object({
  activityLimit: z.coerce.number().int().min(0).max(50).default(5),
  notableLimit: z.coerce.number().int().min(0).max(25).default(5),
  includeArchived: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});

const treeQuery = z.object({
  /** Levels below the root. 0 returns the root alone. */
  depth: z.coerce.number().int().min(0).max(32).default(3),
  includeArchived: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});

/**
 * Node routes.
 *
 * Every handler here is four lines long and that is the point (§7.1): parse, call the service,
 * encode, return. There is no path arithmetic, no alias resolution, no event emission and no
 * transaction in this file. The one thing the HTTP layer decides on its own is the 308, because
 * a redirect is a transport concept — core reports `viaAlias` and this turns it into a status.
 */
export function registerNodeRoutes(router: Router): void {
  router.add(
    {
      method: 'GET',
      url: '/nodes',
      operationId: 'listRoots',
      summary: 'List root nodes',
      description:
        'Nodes with no parent. Under D1 there may be any number of them, including none: a fresh install has an empty tree and no migration creates a node.',
      tags: ['nodes'],
      query: includeArchivedQuery,
      responses: [{ status: 200, schema: nodeListWireSchema, description: 'The roots.' }],
      errors: [401, 403],
    },
    async ({ query, caller, deps }) => {
      const nodes = await deps.service.listRoots(caller, {
        includeArchived: query.includeArchived,
      });
      return { body: { nodes: nodes.map(encodeNode) } };
    },
  );

  router.add(
    {
      method: 'POST',
      url: '/nodes',
      operationId: 'createNode',
      summary: 'Create a node',
      description:
        'Creates the node, its channel, and its `node.created` event in one transaction. Omit `parent` to create a root. The slug defaults to a slugified title and must be unique among its siblings, case-insensitively.',
      tags: ['nodes'],
      body: createNodeInputSchema,
      responses: [{ status: 201, schema: createdNodeWireSchema, description: 'The created node.' }],
      errors: [400, 401, 403, 404, 409, 422],
      idempotent: true,
    },
    async ({ body, caller, deps }) => {
      const created = await deps.service.createNode(caller, body);
      return {
        status: 201,
        body: {
          node: encodeNode(created.node),
          channelId: created.channelId,
          eventSeq: created.eventSeq.toString(),
        },
        headers: { 'Lattice-Node-Id': created.node.id },
      };
    },
  );

  router.add(
    {
      method: 'GET',
      url: '/nodes/by-path/*',
      operationId: 'getNodeByPath',
      summary: 'Get a node by dot path',
      description:
        'Resolves `Game.Inventory.UI`, including through aliases left by earlier moves. A stale path answers `308` with `Location` set to the canonical path and `Lattice-Node-Id` set to the UUID — clients that follow redirects keep working, clients that do not get an actionable error. Aliases never expire.',
      tags: ['nodes'],
      params: wildcardParams,
      responses: [
        { status: 200, schema: resolvedNodeWireSchema, description: 'The node at that path.' },
        {
          status: 308,
          schema: resolvedNodeWireSchema,
          description: 'The path is an alias; the body and `Location` carry the canonical one.',
        },
      ],
      errors: [400, 401, 403, 404],
    },
    async ({ params, caller, deps }) => {
      const resolved = await deps.service.getNode(caller, nodeRefFromParam(params['*']));
      const body = {
        node: encodeNode(resolved.node),
        viaAlias: resolved.viaAlias,
        requestedPath: resolved.requestedPath,
      };

      const headers: Record<string, string> = { 'Lattice-Node-Id': resolved.node.id };
      if (!resolved.viaAlias) return { body, headers };

      // §7.3: a stale path is a permanent redirect to the canonical one, with the UUID in the
      // body and in a header. 308 rather than 301 because the method and body must survive the
      // redirect — a client that followed a 301 on a POST would silently turn it into a GET.
      headers['Location'] = `/nodes/by-path/${resolved.node.path}`;
      return { status: 308, body, headers };
    },
  );

  router.add(
    {
      method: 'GET',
      url: '/nodes/:ref',
      operationId: 'getNode',
      summary: 'Get a node',
      description: '`ref` is a UUID or a dot path. A stale path resolves through its alias.',
      tags: ['nodes'],
      params: refParams,
      responses: [{ status: 200, schema: resolvedNodeWireSchema, description: 'The node.' }],
      errors: [400, 401, 403, 404],
    },
    async ({ params, caller, deps }) => {
      const resolved = await deps.service.getNode(caller, nodeRefFromParam(params.ref));
      return {
        body: {
          node: encodeNode(resolved.node),
          viaAlias: resolved.viaAlias,
          requestedPath: resolved.requestedPath,
        },
        headers: { 'Lattice-Node-Id': resolved.node.id },
      };
    },
  );

  router.add(
    {
      method: 'GET',
      url: '/nodes/:ref/tree',
      operationId: 'getSubtree',
      summary: 'Get a depth-limited subtree',
      description:
        'Every returned node carries its relative `depth`, its `childCount`, and a `rollup` counting **all** descendants by state category — not only the ones inside the requested depth, so a collapsed branch can still say "12 done, 3 blocked".',
      tags: ['nodes'],
      params: refParams,
      query: treeQuery,
      responses: [
        { status: 200, schema: subtreeWireSchema, description: 'The subtree, in path order.' },
      ],
      errors: [400, 401, 403, 404],
    },
    async ({ params, query, caller, deps }) => {
      const nodes = await deps.service.getSubtree(caller, nodeRefFromParam(params.ref), {
        depth: query.depth,
        includeArchived: query.includeArchived,
      });
      return {
        body: {
          nodes: nodes.map((entry) => ({
            node: encodeNode(entry.node),
            depth: entry.depth,
            childCount: entry.childCount,
            rollup: entry.rollup,
          })),
        },
      };
    },
  );

  router.add(
    {
      method: 'GET',
      url: '/nodes/:ref/brief',
      operationId: 'getNodeBrief',
      summary: 'Everything needed to act on a node, in one read',
      description:
        'The orienting read of §8.4: objective, state and its category, assignee, direct facets, children rolled up by category with the notable ones named, **every** descendant counted, live blockers with their notes, what this node is blocking, recent activity, and the `event.seq` the whole thing was taken at. Shaped and capped, never a dump — it is meant to be read before every action rather than rationed. `cursor` is what to pass to `GET /events?afterSeq=` instead of re-reading the brief. Chat is out of Milestone 1 (D3), so there are no pinned decisions and no message digest: those fields are absent rather than empty, because `"decisions": []` is a claim that nobody has decided anything.',
      tags: ['nodes'],
      params: refParams,
      query: briefQuery,
      responses: [{ status: 200, schema: nodeBriefWireSchema, description: 'The brief.' }],
      errors: [400, 401, 403, 404],
    },
    async ({ params, query, caller, deps }) => {
      const brief = await deps.service.getNodeBrief(caller, nodeRefFromParam(params.ref), {
        activityLimit: query.activityLimit,
        notableLimit: query.notableLimit,
        includeArchived: query.includeArchived,
      });
      return {
        body: encodeNodeBrief(brief),
        headers: { 'Lattice-Node-Id': brief.node.id },
      };
    },
  );

  router.add(
    {
      method: 'GET',
      url: '/nodes/:ref/children',
      operationId: 'listChildren',
      summary: 'List direct children',
      tags: ['nodes'],
      params: refParams,
      query: includeArchivedQuery,
      responses: [
        { status: 200, schema: nodeListWireSchema, description: 'Children, in sort-key order.' },
      ],
      errors: [400, 401, 403, 404],
    },
    async ({ params, query, caller, deps }) => {
      const nodes = await deps.service.listChildren(caller, nodeRefFromParam(params.ref), {
        includeArchived: query.includeArchived,
      });
      return { body: { nodes: nodes.map(encodeNode) } };
    },
  );

  router.add(
    {
      method: 'PATCH',
      url: '/nodes/:ref',
      operationId: 'patchNode',
      summary: 'Update a node',
      description:
        "Title, objective, body, assignee, progress, `ext`, state, and slug, applied in one transaction. An explicit `null` clears a nullable field; an absent key leaves it alone. A `state` change is validated against the node's workflow and emits `state.changed`; a `slug` change is a move and rewrites descendant paths.",
      tags: ['nodes'],
      params: refParams,
      body: patchNodeInputSchema,
      responses: [
        { status: 200, schema: patchedNodeWireSchema, description: 'The node after the patch.' },
      ],
      errors: [400, 401, 403, 404, 409, 422],
      idempotent: true,
    },
    async ({ params, body, caller, deps }) => {
      const patched = await deps.service.patchNode(caller, nodeRefFromParam(params.ref), body);
      return {
        body: {
          node: encodeNode(patched.node),
          eventSeqs: patched.eventSeqs.map((seq) => seq.toString()),
        },
      };
    },
  );

  router.add(
    {
      method: 'POST',
      url: '/nodes/:ref/move',
      operationId: 'moveNode',
      summary: 'Move and/or rename a node',
      description:
        'Rewrites the path of the node and every descendant in one statement and writes a single alias row for the old path. Pass `newParent: null` to promote the node to a root. Edges, events, and the channel are untouched: they reference the UUID.',
      tags: ['nodes'],
      params: refParams,
      body: moveNodeBodySchema,
      responses: [{ status: 200, schema: movedNodeWireSchema, description: 'The moved node.' }],
      errors: [400, 401, 403, 404, 409],
      idempotent: true,
    },
    async ({ params, body, caller, deps }) => {
      const moved = await deps.service.moveNode(caller, {
        node: nodeRefFromParam(params.ref),
        ...body,
      });
      return { body: encodeMoved(moved) };
    },
  );

  router.add(
    {
      method: 'POST',
      url: '/nodes/:ref/rename',
      operationId: 'renameNode',
      summary: 'Rename a node',
      description:
        'A title change leaves the path alone. A slug change is a move, and is reported as one.',
      tags: ['nodes'],
      params: refParams,
      body: renameNodeInputSchema.omit({ node: true }),
      responses: [{ status: 200, schema: movedNodeWireSchema, description: 'The renamed node.' }],
      errors: [400, 401, 403, 404, 409],
      idempotent: true,
    },
    async ({ params, body, caller, deps }) => {
      const moved = await deps.service.renameNode(caller, {
        node: nodeRefFromParam(params.ref),
        ...body,
      });
      return { body: encodeMoved(moved) };
    },
  );

  router.add(
    {
      method: 'POST',
      url: '/nodes/:ref/archive',
      operationId: 'archiveNode',
      summary: 'Archive a node',
      description:
        'Soft archive, subtree-aware by default. Nothing is deleted — archiving a parent and leaving its children live would produce work unreachable by navigation but still counted by every rollup.',
      tags: ['nodes'],
      params: refParams,
      body: z.object({ includeDescendants: z.boolean().default(true) }),
      responses: [
        { status: 200, schema: archivedNodesWireSchema, description: 'The archived node.' },
      ],
      errors: [400, 401, 403, 404],
      idempotent: true,
    },
    async ({ params, body, caller, deps }) => {
      const archived = await deps.service.archiveNode(caller, {
        node: nodeRefFromParam(params.ref),
        includeDescendants: body.includeDescendants,
      });
      return {
        body: {
          node: encodeNode(archived.node),
          archived: archived.archived,
          eventSeq: archived.eventSeq.toString(),
        },
      };
    },
  );

  router.add(
    {
      method: 'POST',
      url: '/nodes/:ref/unarchive',
      operationId: 'unarchiveNode',
      summary: 'Undo an archive',
      description:
        'Restores exactly the rows one archive call archived, identified by the `archived_at` they share — work archived earlier or separately stays archived. Refused with `409` when the node’s parent is still archived, because the result would be unreachable by navigation.',
      tags: ['nodes'],
      params: refParams,
      body: z.object({}),
      responses: [
        { status: 200, schema: unarchivedNodesWireSchema, description: 'The restored node.' },
      ],
      errors: [400, 401, 403, 404, 409],
      idempotent: true,
    },
    async ({ params, caller, deps }) => {
      const restored = await deps.service.unarchiveNode(caller, {
        node: nodeRefFromParam(params.ref),
      });
      return {
        body: {
          node: encodeNode(restored.node),
          restored: restored.restored,
          eventSeq: restored.eventSeq.toString(),
        },
      };
    },
  );

  // -------------------------------------------------------------------------
  // Facets on a node
  // -------------------------------------------------------------------------

  router.add(
    {
      method: 'GET',
      url: '/nodes/:ref/facets',
      operationId: 'listNodeFacets',
      summary: 'List a node’s facets',
      description:
        'Every facet that applies to this node, with where each came from: `authored` on this node, `inherited` from an ancestor (named in `source`), or `negated` here. This is the same resolved set `facet:` search matches against, so the two can never disagree.',
      tags: ['facets'],
      params: refParams,
      responses: [
        {
          status: 200,
          schema: facetListWireSchema,
          description: 'Authored, inherited, and negated facets.',
        },
      ],
      errors: [400, 401, 403, 404],
    },
    async ({ params, caller, deps }) => {
      const facets = await deps.service.listFacets(caller, nodeRefFromParam(params.ref));
      return { body: { facets: facets.map(encodeResolvedFacet) } };
    },
  );

  router.add(
    {
      method: 'PUT',
      url: '/nodes/:ref/facets',
      operationId: 'setNodeFacet',
      summary: 'Set a facet on a node',
      description:
        'The value must exist in the registry — that constraint is what keeps a taxonomy a taxonomy. Re-setting the same key and value updates its negation rather than failing.',
      tags: ['facets'],
      params: refParams,
      body: setFacetInputSchema.omit({ node: true }),
      responses: [{ status: 200, schema: facetChangeWireSchema, description: 'The facet row.' }],
      errors: [400, 401, 403, 404],
      idempotent: true,
    },
    async ({ params, body, caller, deps }) => {
      const change = await deps.service.setFacet(caller, {
        node: nodeRefFromParam(params.ref),
        ...body,
      });
      return {
        body: {
          facet: encodeNodeFacet(change.facet),
          eventSeq: change.eventSeq.toString(),
        },
      };
    },
  );

  router.add(
    {
      method: 'DELETE',
      url: '/nodes/:ref/facets',
      operationId: 'removeNodeFacet',
      summary: 'Remove a facet from a node',
      tags: ['facets'],
      params: refParams,
      body: removeFacetInputSchema.omit({ node: true }),
      responses: [
        { status: 200, schema: eventAckWireSchema, description: 'The emitted event sequence.' },
      ],
      errors: [400, 401, 403, 404],
      idempotent: true,
    },
    async ({ params, body, caller, deps }) => {
      const removed = await deps.service.removeFacet(caller, {
        node: nodeRefFromParam(params.ref),
        ...body,
      });
      return { body: { eventSeq: removed.eventSeq.toString() } };
    },
  );

  router.add(
    {
      method: 'GET',
      url: '/nodes/:ref/edges',
      operationId: 'listNodeEdges',
      summary: 'List edges touching a node',
      tags: ['edges'],
      params: refParams,
      query: listEdgesQuerySchema,
      responses: [{ status: 200, schema: edgeListWireSchema, description: 'Matching edges.' }],
      errors: [400, 401, 403, 404],
    },
    async ({ params, query, caller, deps }) => {
      const edges = await deps.service.listEdges(caller, nodeRefFromParam(params.ref), {
        ...(query.kind === undefined ? {} : { kind: query.kind }),
        direction: query.direction,
      });
      return { body: { edges: edges.map(encodeEdge) } };
    },
  );
}

function encodeMoved(moved: MovedNode) {
  return {
    node: encodeNode(moved.node),
    fromPath: moved.fromPath,
    toPath: moved.toPath,
    rewritten: moved.rewritten,
    eventSeq: moved.eventSeq.toString(),
  };
}
