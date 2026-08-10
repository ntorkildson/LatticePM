import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { LatticeService } from '@lattice/core';
import { parseQuery as parseSearchQuery } from '@lattice/search';
import type { Database } from '@lattice/db';
import type { Principal } from '@lattice/schema';
import type { McpConfig } from './config.js';
import type { McpDeps } from './deps.js';
import { registerNodeResource } from './resources/node.js';
import { registerQueryReferenceResource } from './resources/query-reference.js';
import { registerRegistryResource } from './resources/registry.js';
import { createSearchEngine } from './search/engine.js';
import type { QueryParser, SearchEngine } from './search/seam.js';
import { registerChangelogTool } from './tools/changelog.js';
import { registerNodeTools } from './tools/node.js';
import { registerSearchTool } from './tools/search.js';
import { registerTreeTool } from './tools/tree.js';

/**
 * The MCP adapter.
 *
 * It calls `packages/core` directly. It is a sibling of the HTTP server, not a client of it: no
 * loopback through Fastify, no SDK, no second copy of any rule. §7.1 is the reason the MCP server
 * ships on day one at all — it is tool registration over service methods that already exist and
 * are already tested, and there is no domain logic here to get out of step with the API.
 *
 * If a tool in this directory ever wants to compute something — a rollup, a ranking, a "what
 * should I do next" — that computation belongs in `packages/core` with a name and a test, so the
 * web client gets it too. The moment an agent can do something a human cannot because it was
 * implemented in the wrong file, there are two behaviours to debug instead of one.
 *
 * ON DESTRUCTIVE OPERATIONS, for whoever adds the next tools: archive, move, and bulk state
 * changes are NOT in the M1 tool set, which is why nothing here asks for confirmation. §8.5 says
 * what happens when they arrive — an agent principal calling one gets back a **proposal**: a
 * persisted object describing the exact operation, posted into the relevant channel, which a
 * human confirms in the client or CLI before the service layer executes it. Do not expose
 * `archiveNode`, `moveNode`, or a bulk `setState` as a direct tool call. The gate belongs in the
 * service layer, keyed on the principal's kind, so the CLI and any future adapter inherit it;
 * an MCP-only confirmation prompt would be a second behaviour and a bypass waiting to happen.
 */

export interface CreateMcpServerOptions {
  db: Database;
  principal: Principal;
  config: McpConfig;
  /**
   * The search engine.
   *
   * Omitted, one is built from `@lattice/search` over this server's node corpus. Pass your own
   * to compose it differently; pass `null` to run without search, which makes the `search` tool
   * say so instead of quietly returning nothing.
   */
  search?: SearchEngine | null;
  /** Defaults to `parseQuery` from `@lattice/search`, in lockstep with `search`. */
  parseQuery?: QueryParser | null;
  service?: LatticeService;
}

export interface LatticeMcpServer {
  server: McpServer;
  deps: McpDeps;
}

export function createMcpServer(options: CreateMcpServerOptions): LatticeMcpServer {
  const service = options.service ?? new LatticeService({ db: options.db });

  const search =
    options.search === undefined ? createSearchEngine(service, options.principal) : options.search;
  const parseQuery = options.parseQuery === undefined ? parseSearchQuery : options.parseQuery;

  const deps: McpDeps = {
    config: options.config,
    db: options.db,
    service,
    principal: options.principal,
    search,
    parseQuery,
  };

  const server = new McpServer(
    { name: 'lattice', version: options.config.version },
    {
      instructions:
        'Lattice is one tree of work for a game studio. Every node is a unit of work and a place; ' +
        'the tree carries where a thing lives, facets carry what it is about, and edges carry what ' +
        'depends on what.\n\n' +
        'Orient in two calls: `tree` for the shape of an area, then `node_brief` for the node you ' +
        'are acting on — objective, state, blockers, children, recent activity, all in one read.\n\n' +
        'Read `lattice://registry` before you create a node, set a state, or name a facet. Node ' +
        'kinds, workflows, states, and the facet vocabulary are all defined by this studio, not by ' +
        'Lattice, and inventing a value is how a taxonomy stops being one.\n\n' +
        'Nodes are addressed by dot path (Game.Inventory.UI) or UUID, interchangeably, everywhere. ' +
        'Paths change; ids do not; a moved path still resolves.\n\n' +
        'You act as an agent principal. Every read and write is attributed to you in the event ' +
        'log, and `changelog` replays what changed while you were away.',
    },
  );

  registerTreeTool(server, deps);
  registerNodeTools(server, deps);
  registerSearchTool(server, deps);
  registerChangelogTool(server, deps);

  registerRegistryResource(server, deps);
  registerQueryReferenceResource(server, deps);
  registerNodeResource(server, deps);

  return { server, deps };
}
