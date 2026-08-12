import { LatticeError, ProposalRequiredError, type LatticeErrorCode } from '@lattice/core';
import { encodeProposal, type ApiError, type ApiErrorCode } from '@lattice/schema';
import { ZodError } from 'zod';

/**
 * Domain errors to HTTP.
 *
 * The mapping is a lookup table and nothing else. No handler inspects an error message, no
 * handler decides a status, and `packages/core` never learns that HTTP exists — which is what
 * lets the MCP and CLI adapters map the same codes to their own vocabularies without a second
 * classification of the same failures.
 */

/** Authentication failed. The one error class that is genuinely transport-level. */
export class UnauthenticatedError extends Error {
  readonly details: Record<string, unknown>;

  constructor(message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'UnauthenticatedError';
    this.details = details;
  }
}

/**
 * `422` for the two workflow errors, not `400`.
 *
 * The request was syntactically perfect: the field is a string, the string is a valid state key.
 * What failed is a rule about this node's workflow, which a client cannot check without asking
 * the server. Collapsing that into `400` would tell a client "you sent malformed JSON" when it
 * did not, and clients act on that distinction — one is a bug, the other is a prompt to reload
 * the workflow and show the user which states are available.
 *
 * `cycle` is `409`: the request is fine and the graph disagrees with it, which is a conflict.
 */
const STATUS_BY_CODE: Record<LatticeErrorCode, number> = {
  not_found: 404,
  conflict: 409,
  validation: 400,
  forbidden: 403,
  cycle: 409,
  invalid_state: 422,
  invalid_transition: 422,
  /**
   * `202` would be wrong and `403` would be a lie.
   *
   * An agent asked for a destructive operation and got a proposal instead (§8.5). The write did
   * not happen, so this is not a success; the caller was permitted to ask, so it is not a
   * refusal. `409` says "the state of the system means I did not do that", and the envelope's
   * `details.proposal` says what to wait on instead — the whole row, not just its id. The
   * branch that puts it there is in `toHttpError` below, and the reason it is the whole row is
   * that an agent told only "conflict" retries, an agent told "proposal 8f3…" has to make a
   * second call to learn what it says, and an agent handed the proposal can report the sentence
   * a human will be reading and then get on with something else.
   */
  proposal_required: 409,
  internal: 500,
};

export interface HttpErrorResponse {
  status: number;
  body: ApiError;
}

function envelope(code: ApiErrorCode, message: string, details: Record<string, unknown>): ApiError {
  return { error: { code, message, details } };
}

export function toHttpError(error: unknown): HttpErrorResponse {
  /**
   * The 409 that carries its own remedy.
   *
   * Before the general `LatticeError` branch, because `ProposalRequiredError` extends it and the
   * generic mapping would send `details` as the base class built them: an operation name, a node
   * id, a path, and a bare `proposalId`. What a client — and, more to the point, an agent —
   * needs is the proposal itself: its status, who has to decide, and the one-line `summary` a
   * human is about to read. Encoded through the same `encodeProposal` the proposal routes use,
   * so the object in this envelope is byte-identical to the one `GET /proposals/:id` returns and
   * a client can hand it to the same decoder.
   *
   * `proposal` is null in exactly one case: an operation function was called with a hand-built
   * `OperationContext` rather than through `LatticeService`, which cannot open the second
   * transaction the row needs. No HTTP route does that, but the field is nullable rather than
   * absent so a client never has to distinguish "no key" from "no proposal".
   */
  if (error instanceof ProposalRequiredError) {
    return {
      status: STATUS_BY_CODE.proposal_required,
      body: envelope('proposal_required', error.message, {
        ...error.details,
        proposal: error.proposal === null ? null : encodeProposal(error.proposal),
      }),
    };
  }

  if (error instanceof LatticeError) {
    return {
      status: STATUS_BY_CODE[error.code],
      body: envelope(error.code, error.message, error.details),
    };
  }

  if (error instanceof UnauthenticatedError) {
    return { status: 401, body: envelope('unauthenticated', error.message, error.details) };
  }

  if (error instanceof ZodError) {
    return {
      status: 400,
      body: envelope('validation', formatZodError(error), {
        issues: error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
          code: issue.code,
        })),
      }),
    };
  }

  return {
    status: 500,
    body: envelope('internal', 'internal server error', {}),
  };
}

/**
 * One line naming every bad field.
 *
 * Zod's default message is a JSON dump of its issue list, which is unreadable in a terminal and
 * in a toast. `title: expected string, received number; state: Required` is both.
 */
export function formatZodError(error: ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.join('.');
      return path === '' ? issue.message : `${path}: ${issue.message}`;
    })
    .join('; ');
}
