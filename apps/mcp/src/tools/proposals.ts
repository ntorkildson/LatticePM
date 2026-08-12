import { z } from 'zod';
import { PROPOSAL_STATUSES } from '@lattice/schema';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpDeps } from '../deps.js';
import { toToolError } from '../errors.js';
import { encodeProposal, jsonResult } from '../format.js';
import { toNodeRef } from '../refs.js';
import { assigneeHandles } from './tree.js';

/**
 * `proposal_list`, `proposal_get`, `proposal_withdraw` — the agent's half of the §8.5 gate.
 *
 * A proposal is not something anybody asks for: it is what an agent's destructive call BECOMES.
 * There is no `proposal_create` here for the same reason there is none on `LatticeService` — a
 * second door into that table would have none of the authorization the first one performs on the
 * way through.
 *
 * APPROVE AND REJECT ARE DELIBERATELY ABSENT, and their absence is not the enforcement.
 * `packages/core` refuses a non-human decider outright: `assertHumanDecider` in `proposals.ts`
 * throws `forbidden` for an agent and for a service principal alike, before anything is read, so
 * an agent that reached those methods through any adapter would be refused anyway. What omitting
 * them from this surface buys is that an agent never sees a tool it must be told not to use —
 * a listed capability an agent is expected to decline is an invitation to reason about why, and
 * the whole mechanism exists to keep that question from arising.
 *
 * WITHDRAWAL IS DIFFERENT AND IS HERE. The proposer taking back its own pending request removes
 * rather than applies; core enforces that it is the proposer's own and that it is still pending.
 * An agent that has changed its mind should be able to stop wasting a human's attention.
 */
export function registerProposalTools(server: McpServer, deps: McpDeps): void {
  registerProposalList(server, deps);
  registerProposalGet(server, deps);
  registerProposalWithdraw(server, deps);
}

function registerProposalList(server: McpServer, deps: McpDeps): void {
  server.registerTool(
    'proposal_list',
    {
      title: 'List proposals',
      description:
        'Proposals waiting on a human, newest first. Scoped by the node a proposal TARGETS, ' +
        'including its whole subtree by default, because the question is "what is outstanding ' +
        'under here". Defaults to pending; pass `status: "all"` or a specific status to see what ' +
        'was decided. `mine: true` narrows to the proposals this principal filed, which is how ' +
        "you check on your own requests without reading everybody else's.",
      inputSchema: {
        node: z
          .string()
          .optional()
          .describe('Scope to this node and its subtree. Omit for the whole tree.'),
        includeSubtree: z
          .boolean()
          .default(true)
          .describe('False restricts to proposals targeting exactly `node`.'),
        status: z
          .enum([...PROPOSAL_STATUSES, 'all'])
          .default('pending')
          .describe('`applied` is a proposal a human approved and the service then executed.'),
        mine: z.boolean().default(false).describe('Only proposals filed by this principal.'),
        limit: z.number().int().min(1).max(200).default(50),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ node, includeSubtree, status, mine, limit }) => {
      try {
        const proposals = await deps.service.listProposals(deps.caller, {
          includeSubtree,
          status,
          limit,
          ...(node === undefined ? {} : { node: toNodeRef(node) }),
          ...(mine ? { proposedBy: deps.principal.id } : {}),
        });

        const handles = await assigneeHandles(deps, [
          ...proposals.map((proposal) => proposal.proposedBy),
          ...proposals.map((proposal) => proposal.decidedBy),
        ]);

        return jsonResult({
          proposals: proposals.map((proposal) => encodeProposal(proposal, handles)),
        });
      } catch (error) {
        return toToolError(error);
      }
    },
  );
}

function registerProposalGet(server: McpServer, deps: McpDeps): void {
  server.registerTool(
    'proposal_get',
    {
      title: 'Get a proposal',
      description:
        'One proposal in full, including the exact `params` that will be applied if a human ' +
        'approves it and the id of the message announcing it in the target channel. Poll this ' +
        'after a destructive call came back as `proposal_required`: `pending` means still ' +
        'waiting, `applied` means a human approved it and the operation ran, `rejected` means ' +
        'they said no, and `failed` means it was approved but the operation raised — `error` ' +
        'says what. `withdrawn` means you took it back.',
      inputSchema: {
        id: z.string().uuid().describe('The proposal id, from a proposal_required result.'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ id }) => {
      try {
        const proposal = await deps.service.getProposal(deps.caller, id);
        const handles = await assigneeHandles(deps, [proposal.proposedBy, proposal.decidedBy]);
        return jsonResult(encodeProposal(proposal, handles, { params: true }));
      } catch (error) {
        return toToolError(error);
      }
    },
  );
}

function registerProposalWithdraw(server: McpServer, deps: McpDeps): void {
  server.registerTool(
    'proposal_withdraw',
    {
      title: 'Withdraw your own proposal',
      description:
        'Take back a pending proposal you filed. Only the proposer may — withdrawing removes a ' +
        'request rather than applying it, which is why it is the one decision an agent can make ' +
        "about a proposal. Somebody else's proposal is theirs to withdraw and a human's to " +
        'reject. A proposal that is already decided cannot be withdrawn. Use this when you have ' +
        "changed your mind or filed the wrong thing, rather than leaving it in a human's channel.",
      inputSchema: {
        id: z.string().uuid().describe('The proposal id.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ id }) => {
      try {
        const decided = await deps.service.withdrawProposal(deps.caller, { id });
        const handles = await assigneeHandles(deps, [
          decided.proposal.proposedBy,
          decided.proposal.decidedBy,
        ]);
        return jsonResult({
          ...encodeProposal(decided.proposal, handles),
          eventSeqs: decided.eventSeqs.map((value) => value.toString()),
        });
      } catch (error) {
        return toToolError(error);
      }
    },
  );
}
