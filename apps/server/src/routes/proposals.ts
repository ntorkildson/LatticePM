import { z } from 'zod';
import {
  approveProposalInputSchema,
  decidedProposalWireSchema,
  encodeProposal,
  proposalListWireSchema,
  proposalStatusSchema,
  proposalWireSchema,
  queryFlagSchema,
  rejectProposalInputSchema,
  uuidSchema,
} from '@lattice/schema';
import type { DecidedProposal } from '@lattice/core';
import { nodeRefFromParam } from '../http/refs.js';
import type { Router } from '../http/route.js';

/**
 * The human-confirmation queue (§8.5).
 *
 * Nothing here creates a proposal, and there is no route that could. A proposal is what an
 * agent's destructive call BECOMES — the gate throws inside the operation function, and
 * `LatticeService.transaction` persists the row in a fresh transaction and re-throws a
 * `ProposalRequiredError` carrying it, which `errors.ts` renders as a `409` with the whole
 * proposal in `details.proposal`. So the shape of the feature over HTTP is:
 *
 *   1. an agent calls `POST /nodes/:ref/archive` and gets `409 proposal_required`, with the
 *      proposal in the error envelope, so it learns what to wait on without a second call;
 *   2. a human sees the announcement in the target node's channel, or polls `GET /proposals`;
 *   3. a human calls `POST /proposals/:id/approve`, which runs the ORIGINAL operation with the
 *      approver as the actor.
 *
 * Step 3 is why approving is a `409` risk rather than a rubber stamp: the underlying action is
 * authorized against the approver, and a proposal whose target has moved or been archived since
 * it was written is refused rather than applied to something other than what was read.
 *
 * The one decision path an agent may walk is withdrawal, because it removes rather than applies.
 */

const idParams = z.object({ id: uuidSchema });

/**
 * `node` arrives as a URL segment would: a UUID or a dot path, resolved by the same
 * `nodeRefFromParam` every other route uses, so `?node=Game.Audio` and `?node=9f3c…` are
 * interchangeable here exactly as they are in `/nodes/:ref`.
 *
 * `includeSubtree` is `queryFlagSchema` and never `z.coerce.boolean()` — `Boolean('false')` is
 * `true`, which is how `includeArchived=false` once searched *more*.
 */
const listQuery = z.object({
  node: z.string().min(1).optional(),
  includeSubtree: queryFlagSchema.default(true),
  status: z.union([proposalStatusSchema, z.literal('all')]).default('pending'),
  proposedBy: uuidSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

function decided(result: DecidedProposal): { body: unknown } {
  return {
    body: {
      proposal: encodeProposal(result.proposal),
      eventSeqs: result.eventSeqs.map((seq) => seq.toString()),
    },
  };
}

/**
 * The body of a decision: a note, and nothing else. The id is in the URL.
 *
 * `.default({})` so a caller that sends `{}` — or a client library that sends no body for a
 * route it knows takes none — is not a 400. The note is the only thing a decision can carry.
 */
const decisionBody = approveProposalInputSchema.omit({ id: true }).default({});
/** Same shape, named separately so the generated document reads as two operations, not one. */
const rejectionBody = rejectProposalInputSchema.omit({ id: true }).default({});
/** Withdrawal has nothing to say: it is the proposer changing its mind. */
const withdrawalBody = z.object({}).default({});

export function registerProposalRoutes(router: Router): void {
  router.add(
    {
      method: 'GET',
      url: '/proposals',
      operationId: 'listProposals',
      summary: 'List proposals',
      description:
        'Scoped by the node a proposal TARGETS, with the subtree included by default, because the question is "what is waiting on me under this branch". Defaults to `pending` for the same reason; pass `status=all` for the history. Authorized as an ordinary read against the scoping node — or against the whole tree when there is none.',
      tags: ['proposals'],
      query: listQuery,
      responses: [
        {
          status: 200,
          schema: proposalListWireSchema,
          description: 'Matching proposals, newest first.',
        },
      ],
      errors: [400, 401, 403, 404],
    },
    async ({ query, caller, deps }) => {
      const proposals = await deps.service.listProposals(caller, {
        ...(query.node === undefined ? {} : { node: nodeRefFromParam(query.node) }),
        includeSubtree: query.includeSubtree,
        status: query.status,
        ...(query.proposedBy === undefined ? {} : { proposedBy: query.proposedBy }),
        limit: query.limit,
      });
      return { body: { proposals: proposals.map(encodeProposal) } };
    },
  );

  router.add(
    {
      method: 'GET',
      url: '/proposals/:id',
      operationId: 'getProposal',
      summary: 'Get one proposal',
      description:
        'An ordinary read against the target node, so anybody who can see the node can see what was asked of it. `summary` is derived on every read rather than stored, so an operation this build does not know about still renders as a sentence rather than as an error.',
      tags: ['proposals'],
      params: idParams,
      responses: [{ status: 200, schema: proposalWireSchema, description: 'The proposal.' }],
      errors: [400, 401, 403, 404],
    },
    async ({ params, caller, deps }) => ({
      body: encodeProposal(await deps.service.getProposal(caller, params.id)),
    }),
  );

  router.add(
    {
      method: 'POST',
      url: '/proposals/:id/approve',
      operationId: 'approveProposal',
      summary: 'Approve a proposal and apply it',
      description:
        'Only a `human` principal may: an agent approving an agent — including its own request — is the mechanism switched off, and no role could make it true. The UNDERLYING action is authorized against the approver, not a generic "may you approve": somebody who could not archive `Game.Audio` themselves cannot approve an agent\'s request to. Approval and execution are one transaction, so the proposal comes back `applied` or the call fails. A proposal whose target has moved or been archived since it was written answers `409` — reject it and propose again against the node as it is now.',
      tags: ['proposals'],
      params: idParams,
      body: decisionBody,
      responses: [
        {
          status: 200,
          schema: decidedProposalWireSchema,
          description: 'The applied proposal, its `result`, and the events it emitted.',
        },
      ],
      errors: [400, 401, 403, 404, 409, 422],
      idempotent: true,
    },
    async ({ params, body, caller, deps }) =>
      decided(await deps.service.approveProposal(caller, { id: params.id, ...body })),
  );

  router.add(
    {
      method: 'POST',
      url: '/proposals/:id/reject',
      operationId: 'rejectProposal',
      summary: 'Reject a proposal',
      description:
        "Same decider rule and same authority check as approving one, and nothing is applied. The `note` is recorded on the proposal and carried on the `proposal.rejected` event, so a refusal has a reason attached to it rather than living in somebody's memory.",
      tags: ['proposals'],
      params: idParams,
      body: rejectionBody,
      responses: [
        {
          status: 200,
          schema: decidedProposalWireSchema,
          description: 'The rejected proposal and the event it emitted.',
        },
      ],
      errors: [400, 401, 403, 404, 409],
      idempotent: true,
    },
    async ({ params, body, caller, deps }) =>
      decided(await deps.service.rejectProposal(caller, { id: params.id, ...body })),
  );

  router.add(
    {
      method: 'POST',
      url: '/proposals/:id/withdraw',
      operationId: 'withdrawProposal',
      summary: 'Withdraw your own pending proposal',
      description:
        "The one decision path an agent may walk, because it removes rather than applies: an agent that has thought better of a request should not have to occupy a human's attention to drop it. Only the proposer, and only while pending — an admin who wants somebody else's proposal gone rejects it, which leaves a decider on the record.",
      tags: ['proposals'],
      params: idParams,
      body: withdrawalBody,
      responses: [
        {
          status: 200,
          schema: decidedProposalWireSchema,
          description: 'The withdrawn proposal and the event it emitted.',
        },
      ],
      errors: [400, 401, 403, 404, 409],
      idempotent: true,
    },
    async ({ params, caller, deps }) =>
      decided(await deps.service.withdrawProposal(caller, { id: params.id })),
  );
}
