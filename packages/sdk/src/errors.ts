import {
  apiErrorSchema,
  decodeProposal,
  proposalWireSchema,
  type ApiErrorCode,
  type Proposal,
} from '@lattice/schema';

/**
 * What every failed call throws.
 *
 * `code` is the domain code the server sent — `conflict`, `invalid_state`, `cycle` — not an HTTP
 * status, because a caller almost always wants to branch on what went wrong rather than on which
 * number the transport chose for it. The status is there when it is what you need.
 *
 * `details` is the structured half of the error: `validStates` on an `invalid_state`, the offending
 * `cycle` on a `cycle`, the existing path on a duplicate slug. It is the difference between
 * showing a user their options and showing them a sentence.
 */
export class LatticeApiError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode | 'transport';
  readonly details: Record<string, unknown>;
  readonly method: string;
  readonly url: string;

  constructor(input: {
    status: number;
    code: ApiErrorCode | 'transport';
    message: string;
    details?: Record<string, unknown>;
    method: string;
    url: string;
  }) {
    super(input.message);
    this.name = 'LatticeApiError';
    this.status = input.status;
    this.code = input.code;
    this.details = input.details ?? {};
    this.method = input.method;
    this.url = input.url;
  }

  /** True for the failures worth retrying: transport trouble and 5xx. Never for a 4xx. */
  get retryable(): boolean {
    return this.code === 'transport' || this.status >= 500;
  }
}

/**
 * The proposal behind a `proposal_required` refusal, or null for any other failure.
 *
 * An agent's destructive call does not fail — it becomes a proposal (§8.5). The server answers
 * `409` with `code: 'proposal_required'` and the whole persisted proposal in `details.proposal`,
 * precisely so that the caller learns WHAT TO WAIT ON rather than just "conflict". An agent that
 * is told only "conflict" retries; one that is handed the proposal reports the sentence a human
 * is about to read and moves on:
 *
 * ```ts
 * try {
 *   await client.nodes.archive('Game.Audio');
 * } catch (error) {
 *   const proposal = proposalFromError(error);
 *   if (proposal === null) throw error;
 *   log(`waiting on a human: ${proposal.summary} (${proposal.id})`);
 * }
 * ```
 *
 * Returns null rather than throwing for anything unrecognisable — a different code, a server
 * that has not shipped this yet, a proposal shape a newer server sends that this build cannot
 * parse — because a decoder on an ERROR path that can itself throw replaces one legible failure
 * with two.
 */
export function proposalFromError(error: unknown): Proposal | null {
  if (!(error instanceof LatticeApiError) || error.code !== 'proposal_required') return null;
  const parsed = proposalWireSchema.safeParse(error.details['proposal']);
  return parsed.success ? decodeProposal(parsed.data) : null;
}

export function errorFromResponse(
  status: number,
  payload: unknown,
  method: string,
  url: string,
): LatticeApiError {
  const parsed = apiErrorSchema.safeParse(payload);
  if (parsed.success) {
    return new LatticeApiError({
      status,
      code: parsed.data.error.code,
      message: parsed.data.error.message,
      details: parsed.data.error.details,
      method,
      url,
    });
  }

  return new LatticeApiError({
    status,
    code: status === 401 ? 'unauthenticated' : 'internal',
    message:
      typeof payload === 'string' && payload !== ''
        ? payload
        : `${method} ${url} failed with status ${status}`,
    method,
    url,
  });
}
