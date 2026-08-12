import { LatticeError, ProposalRequiredError } from '@lattice/core';
import { ZodError } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { UnauthenticatedError } from './auth.js';

/**
 * Domain errors to tool results.
 *
 * A lookup table and nothing else, exactly like `apps/server/src/errors.ts`. Nothing here
 * inspects a message and nothing here decides policy — `packages/core` classified the failure
 * already, and this turns that classification into something an agent can act on.
 *
 * A failed tool call returns `isError: true` rather than throwing a protocol error. The
 * distinction matters for agents: a protocol error is a fault in the conversation, while
 * `isError` is a result the model reads and can respond to. "State 'approved' is not in workflow
 * 'engineering'; valid states are todo, in_progress, ..." is a message an agent can recover from
 * on its own, so the structured `details` core supplies are included verbatim.
 */

export interface ToolErrorPayload {
  error: string;
  message: string;
  details?: Record<string, unknown>;
}

export function toToolError(error: unknown): CallToolResult {
  const payload = classify(error);
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(payload) }],
  };
}

/**
 * The one case that gets more than a lookup, and the reason is the whole point of §8.5.
 *
 * `ProposalRequiredError` IS a `LatticeError`, so the generic branch would render it correctly
 * and uselessly: `{"error":"proposal_required","message":"…","details":{"proposalId":"8f3…"}}`
 * tells an agent that something went wrong and nothing about what to do next. An agent that reads
 * a bare refusal retries — and every retry files a SECOND proposal, so the failure mode of an
 * unclear message here is a human's channel filling up with duplicates of a request they simply
 * have not got to yet.
 *
 * So the rendering says the four things an agent needs and cannot infer: NOTHING WAS CHANGED; the
 * proposal's id and the sentence a human will read in the channel; that a human — never this
 * agent, and never any agent — is who approves it; and which tools track or take back the
 * request. It stays `isError: true`, because the operation did not happen and a success result
 * would be a lie the agent reports onward as work completed. `apps/server` makes the same call,
 * which is why `proposal_required` is a 4xx there rather than a 202.
 *
 * `proposal` is null only when an operation function was called with a hand-built context instead
 * of through `LatticeService` (see `packages/core/src/proposal-gate.ts`). No adapter does that,
 * but the message stays honest about it rather than printing `proposalId: null` as if it were one.
 */
function classifyProposal(error: ProposalRequiredError): ToolErrorPayload {
  const proposal = error.proposal;
  if (proposal === null) {
    return {
      error: 'proposal_required',
      message:
        `${error.operation} on '${error.targetPath}' is destructive and you are an agent, so it ` +
        'must be proposed for a human to confirm. No proposal was recorded — this build reached ' +
        'the operation without a service transaction, which is a bug worth reporting.',
      details: { operation: error.operation, path: error.targetPath, nodeId: error.targetNodeId },
    };
  }

  return {
    error: 'proposal_required',
    message:
      `Nothing was changed. ${error.operation} on '${error.targetPath}' is a destructive ` +
      `operation, so it was recorded as proposal ${proposal.id} for a human to approve: ` +
      `"${proposal.summary}". It has been announced in the ${error.targetPath} channel. ` +
      'Do not retry the operation — a retry files a second proposal. Check on it with ' +
      `proposal_get({ id: "${proposal.id}" }), read the reply with ` +
      `messages_list({ node: "${error.targetPath}" }), and take it back with ` +
      `proposal_withdraw({ id: "${proposal.id}" }) if you change your mind. You cannot approve ` +
      'it yourself; only a human can approve any proposal.',
    details: {
      operation: error.operation,
      proposalId: proposal.id,
      status: proposal.status,
      summary: proposal.summary,
      path: error.targetPath,
      nodeId: error.targetNodeId,
      params: error.params,
      ...(proposal.messageId === null ? {} : { announcedAs: proposal.messageId }),
    },
  };
}

function classify(error: unknown): ToolErrorPayload {
  // Above the `LatticeError` branch, which is a supertype of this one. See `classifyProposal`.
  if (error instanceof ProposalRequiredError) return classifyProposal(error);
  if (error instanceof LatticeError) {
    return {
      error: error.code,
      message: error.message,
      ...(Object.keys(error.details).length > 0 ? { details: error.details } : {}),
    };
  }
  if (error instanceof UnauthenticatedError) {
    return { error: 'unauthenticated', message: error.message, details: error.details };
  }
  if (error instanceof ZodError) {
    return {
      error: 'validation',
      message: error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; '),
    };
  }
  return {
    error: 'internal',
    message: error instanceof Error ? error.message : String(error),
  };
}
