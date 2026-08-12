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
        if (existing !== undefined) {
          return `A node already exists at ${existing}. Pick a different name.`;
        }
        // A proposal whose target moved, or was archived, between being written and being
        // approved. The whole point of that check is that a human agreed to a specific sentence
        // about a specific node, so the answer has to name what changed under it — not
        // "conflict", and not the proposal's id, which is the one part nobody can act on.
        const proposedPath = detail(error, 'proposedPath');
        const currentPath = detail(error, 'currentPath');
        if (typeof proposedPath === 'string' && typeof currentPath === 'string') {
          return `This was proposed against ${proposedPath}, which has since moved to ${currentPath}. Nothing was applied. Reject it and let the proposer ask again for the node as it is now.`;
        }
        const proposedArchived = detail(error, 'proposedArchived');
        const currentArchived = detail(error, 'currentArchived');
        if (typeof proposedArchived === 'boolean' && typeof currentArchived === 'boolean') {
          return `This was proposed when the node was ${
            proposedArchived ? 'archived' : 'live'
          }, and it is ${
            currentArchived ? 'archived' : 'live'
          } now — so it no longer describes what would happen. Nothing was applied.`;
        }
        return error.message;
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
