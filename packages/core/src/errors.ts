/**
 * Domain errors.
 *
 * Every one carries a stable `code`. Adapters map codes to their own vocabulary — HTTP statuses,
 * MCP error shapes, CLI exit codes — without pattern-matching on messages, and without core
 * knowing that HTTP exists. `details` is structured because the useful part of "that state does
 * not exist" is the list of states that do.
 */

export type LatticeErrorCode =
  | 'not_found'
  | 'conflict'
  | 'validation'
  | 'forbidden'
  | 'cycle'
  | 'invalid_state'
  | 'invalid_transition'
  /**
   * An agent asked for a destructive operation and got a proposal instead (§8.5).
   *
   * The class is `ProposalRequiredError` in `proposal-gate.ts`, which is where the reasoning
   * lives. It is a domain error rather than a success shape because the write the caller asked
   * for did NOT happen, and a 2xx carrying "I did not do that" is how an agent talks itself into
   * believing the work is done.
   */
  | 'proposal_required'
  | 'internal';

export class LatticeError extends Error {
  readonly code: LatticeErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: LatticeErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.details = details;
  }
}

export class NotFoundError extends LatticeError {
  constructor(message: string, details: Record<string, unknown> = {}) {
    super('not_found', message, details);
  }
}

/** The write is well-formed but collides with something that already exists. */
export class ConflictError extends LatticeError {
  constructor(message: string, details: Record<string, unknown> = {}) {
    super('conflict', message, details);
  }
}

export class ValidationError extends LatticeError {
  constructor(message: string, details: Record<string, unknown> = {}) {
    super('validation', message, details);
  }
}

export class ForbiddenError extends LatticeError {
  constructor(message: string, details: Record<string, unknown> = {}) {
    super('forbidden', message, details);
  }
}

/** A `blocks` edge that would close a loop, or a move that would reparent a node under itself. */
export class CycleError extends LatticeError {
  constructor(message: string, details: Record<string, unknown> = {}) {
    super('cycle', message, details);
  }
}

/** The requested state key is not in the node's workflow. `details.validStates` lists what is. */
export class InvalidStateError extends LatticeError {
  constructor(message: string, details: Record<string, unknown> = {}) {
    super('invalid_state', message, details);
  }
}

/** The workflow enforces transitions and this one is not in its graph. */
export class InvalidTransitionError extends LatticeError {
  constructor(message: string, details: Record<string, unknown> = {}) {
    super('invalid_transition', message, details);
  }
}

/** Postgres SQLSTATE codes this package interprets rather than propagates. */
export const PG_ERRCODE = {
  uniqueViolation: '23505',
  foreignKeyViolation: '23503',
  checkViolation: '23514',
  /** Raised by the `edge` trigger for a `blocks` cycle. */
  latticeBlocksCycle: 'LT001',
  /** Raised by the `node` trigger when a state is not in the node's workflow. */
  latticeUnknownState: 'LT002',
} as const;

/**
 * Read a driver error field, following the `cause` chain.
 *
 * Drizzle wraps driver errors in its own error whose message is the failed SQL, so the
 * `SQLSTATE` that tells us *why* the write failed is one or more levels down. Walking the chain
 * rather than reading the top-level property is the difference between "duplicate edge" and a
 * generic 500.
 */
function pgErrorField(error: unknown, field: string): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth++) {
    const value = (current as Record<string, unknown>)[field];
    if (typeof value === 'string') return value;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

export function pgErrorCode(error: unknown): string | undefined {
  return pgErrorField(error, 'code');
}

export function pgConstraintName(error: unknown): string | undefined {
  return pgErrorField(error, 'constraint');
}
