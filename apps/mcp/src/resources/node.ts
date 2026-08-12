import { ResourceTemplate, type McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpDeps } from '../deps.js';
import { encodeBrief } from '../format.js';
import { toNodeRef } from '../refs.js';

/**
 * `lattice://node/<path>` — a node brief, addressable as a resource (§8.3).
 *
 * The same bytes `node_brief` returns, reachable without a tool round trip: a client can attach
 * `lattice://node/Game.Inventory.UI` to a conversation the way it would attach a file, and a
 * human can paste the URI into a prompt. It resolves stale paths through the alias table like
 * everything else, so a URI written into a standing instruction six months ago still lands on the
 * right node — which is precisely the case §7.3 exists for.
 *
 * The list callback enumerates roots only. Listing every node would ship the whole tree into a
 * resource picker, and the tree is what `tree` and `search` are for.
 */
export function registerNodeResource(server: McpServer, deps: McpDeps): void {
  server.registerResource(
    'node',
    new ResourceTemplate('lattice://node/{path}', {
      list: async () => {
        const roots = await deps.service.listRoots(deps.caller, {});
        return {
          resources: roots.map((root) => ({
            uri: `lattice://node/${root.path}`,
            name: root.path,
            title: root.title,
            mimeType: 'application/json',
          })),
        };
      },
    }),
    {
      title: 'Node brief',
      description:
        'A node brief by dot path or UUID: objective, state, assignee and PM, facets, children ' +
        'by state category, open blockers with their edge ids, pinned Decisions, and recent ' +
        'activity. Same content as the node_brief tool.',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const raw = variables.path;
      const value = Array.isArray(raw) ? (raw[0] ?? '') : raw;
      const brief = await deps.service.getNodeBrief(deps.caller, toNodeRef(String(value)), {});
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(encodeBrief(brief)),
          },
        ],
      };
    },
  );
}
