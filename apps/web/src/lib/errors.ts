import { LatticeApiError } from '@lattice/sdk';

/**
 * An API error, as a sentence someone can act on.
 *
 * Branching is on `error.code`, never on the HTTP status — the SDK is explicit that the domain
 * code is the stable thing and the status is a lookup table. The codes that carry structured
 * `details` are the ones worth spelling out, because "invalid state" alone is useless and
 * "`shipped` is not a state in this workflow; it has requested, blockout, first_pass" is a fix.
 */
export function describeError(error: unknown): string {
  if (error instanceof LatticeApiError) {
    switch (error.code) {
      case 'unauthenticated':
        return 'Not signed in. Add a token, or point this at a server running in dev mode.';
      case 'forbidden':
        // The server's own denials name the role, the verb, and the node — "write denied: dana is
        // a contractor with no path grants, so write on 'Game.Combat.HUD' is not permitted" — and
        // every one of those is something the reader can act on. Replacing that with a generic
        // sentence would be throwing away the only part of a 403 worth reading.
        return error.message === '' ? 'You are not allowed to do that.' : error.message;
      case 'not_found':
        return 'That node no longer exists.';
      case 'conflict': {
        const existing = detail(error, 'existingPath');
        return existing === undefined
          ? error.message
          : `A node already exists at ${existing}. Pick a different name.`;
      }
      case 'cycle': {
        const cycle = detail(error, 'cycle');
        return Array.isArray(cycle)
          ? `That would create a cycle: ${cycle.join(' → ')}`
          : error.message;
      }
      case 'invalid_state': {
        const valid = detail(error, 'validStates');
        return Array.isArray(valid)
          ? `That state is not in this node's workflow. Valid states: ${valid.join(', ')}.`
          : error.message;
      }
      case 'invalid_transition':
        return `${error.message} This workflow enforces its transition list.`;
      case 'validation': {
        const kinds = detail(error, 'validKinds');
        return Array.isArray(kinds)
          ? `${error.message} Registered kinds: ${kinds.join(', ')}.`
          : error.message;
      }
      case 'transport':
        return `Cannot reach the server: ${error.message}`;
      default:
        return error.message;
    }
  }
  if (error instanceof Error) return error.message;
  return 'Something went wrong.';
}

function detail(error: LatticeApiError, key: string): unknown {
  const details = error.details as Record<string, unknown> | undefined;
  return details?.[key];
}

/** True when the error means "your credential is not good", whatever the transport said. */
export function isUnauthenticated(error: unknown): boolean {
  return error instanceof LatticeApiError && error.code === 'unauthenticated';
}
