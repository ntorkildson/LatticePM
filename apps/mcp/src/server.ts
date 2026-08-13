import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { LatticeService, toCaller, type Actor } from '@lattice/core';
import { parseQuery as parseSearchQuery } from '@lattice/search';
import type { Database } from '@lattice/db';
import type { McpConfig } from './config.js';
import type { McpDeps } from './deps.js';
import { registerNodeResource } from './resources/node.js';
import { registerQueryReferenceResource } from './resources/query-reference.js';
import { registerRegistryResource } from './resources/registry.js';
import { createSearchEngine } from './search/engine.js';
import type { QueryParser, SearchEngine } from './search/seam.js';
import { registerChangelogTool } from './tools/changelog.js';
import { registerChatTools } from './tools/chat.js';
import { registerEdgeTools } from './tools/edges.js';
import { registerLensTools } from './tools/lenses.js';
import { registerNodeTools } from './tools/node.js';
import { registerNodeWriteTools } from './tools/node-write.js';
import { registerProposalTools } from './tools/proposals.js';
import { registerSearchTool } from './tools/search.js';
import { registerTreeTool } from './tools/tree.js';
import { registerWhoamiTool } from './tools/whoami.js';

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
 * ON DESTRUCTIVE OPERATIONS — the M1 standing instruction, now discharged. It said that when
 * archive, move, and bulk state changes arrived, an agent calling one must get back a **proposal**
 * a human confirms; that the gate belongs in the service layer keyed on the principal's kind, so
 * every adapter inherits it; and that `archiveNode`, `moveNode` and a bulk `setState` must not be
 * exposed as direct tool calls with an MCP-only confirmation prompt in front of them.
 *
 * That is what M3 built, and what this file now assumes. `requireProposal` lives inside the
 * OPERATION FUNCTIONS in `packages/core` — not on the service class — so `patchNode` reaching
 * `setState` is gated too (`packages/core/src/proposal-gate.ts`). The tools below are therefore
 * ORDINARY tool calls: `node_archive` and `node_move` ask the service to do the thing, and the
 * service decides. A human's call executes; an agent's call comes back as `ProposalRequiredError`
 * carrying a persisted proposal id, which `toToolError` renders as a workflow an agent can follow
 * (`errors.ts`). There is no confirmation prompt in this package and there must never be one: it
 * would be a second behaviour and a bypass waiting to happen.
 *
 * `approveProposal` and `rejectProposal` are deliberately NOT registered. Only a human may
 * approve — `packages/core` refuses every other `kind` outright, so this is a second lock on a
 * door that is already locked — and putting them on the agent surface would invite exactly the
 * confusion the gate exists to prevent. `proposal_withdraw` IS here, because taking back your own
 * pending request removes rather than applies.
 *
 * What is genuinely this adapter's own job, and the one thing it can get wrong by itself: passing
 * a `Caller` rather than a bare `Principal` to every service call. See `deps.ts`.
 */

export interface CreateMcpServerOptions {
  db: Database;
  /**
   * Who this server acts as, and how far its credential reaches.
   *
   * A `Caller` — `{ principal, scope }`, which is what `resolveCaller` returns — for a server
   * started with an API token. A bare `Principal` is accepted and means what it means everywhere
   * else in this codebase: no attenuation. Pass one only when there is genuinely no credential to
   * attenuate by, which is dev mode and tests.
   */
  caller: Actor;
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
  const caller = toCaller(options.caller);

  const search =
    options.search === undefined ? createSearchEngine(service, caller) : options.search;
  const parseQuery = options.parseQuery === undefined ? parseSearchQuery : options.parseQuery;

  const deps: McpDeps = {
    config: options.config,
    db: options.db,
    service,
    caller,
    principal: caller.principal,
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
        'Orient in three calls: `whoami` for what this credential may do and where, `tree` for the ' +
        'shape of an area, then `node_brief` for the node you are acting on — objective, state, ' +
        'blockers, children, recent activity, all in one read.\n\n' +
        'Read `lattice://registry` before you create a node, set a state, or name a facet. Node ' +
        'kinds, workflows, states, and the facet vocabulary are all defined by this studio, not by ' +
        'Lattice, and inventing a value is how a taxonomy stops being one.\n\n' +
        'Nodes are addressed by dot path (Game.Inventory.UI) or UUID, interchangeably, everywhere. ' +
        'Paths change; ids do not; a moved path still resolves.\n\n' +
        'DESTRUCTIVE OPERATIONS COME BACK AS PROPOSALS. Archiving, unarchiving, moving, deleting ' +
        'an edge, and moving work into a done or dropped state are gated for agent principals: ' +
        'the call is refused with `proposal_required`, a proposal is recorded, and it is announced ' +
        "in the target node's channel for a human to approve. Nothing changed, and the call is not " +
        'worth retrying — a retry files a second proposal. Track it with `proposal_get`, read the ' +
        'reply with `messages_list`, and use `proposal_withdraw` if you change your mind. Nobody ' +
        'but a human can approve a proposal, including you.\n\n' +
        'Every node has a channel. `messages_list` reads it, `message_post` writes to it, and a ' +
        '`#Game.Inventory.UI` token in a message becomes a real reference visible from that node. ' +
        'Say what you did and why in the channel of the node you did it on: the next reader — ' +
        'human or agent — starts from the brief, and the brief shows what was decided there.\n\n' +
        'You act as an agent principal. Every read and write is attributed to you in the event ' +
        'log, and `changelog` replays what changed while you were away.',
    },
  );

  registerWhoamiTool(server, deps);
  registerTreeTool(server, deps);
  registerNodeTools(server, deps);
  registerNodeWriteTools(server, deps);
  registerEdgeTools(server, deps);
  registerLensTools(server, deps);
  registerChatTools(server, deps);
  registerProposalTools(server, deps);
  registerSearchTool(server, deps);
  registerChangelogTool(server, deps);

  registerRegistryResource(server, deps);
  registerQueryReferenceResource(server, deps);
  registerNodeResource(server, deps);

  return { server, deps };
}
