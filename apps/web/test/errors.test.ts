import { describe, expect, it } from 'vitest';
import { LatticeApiError } from '@lattice/sdk';
import { describeError, isUnauthenticated } from '../src/lib/errors.js';
import { newIdempotencyKey } from '../src/lib/idempotency.js';

function apiError(
  code: string,
  details?: Record<string, unknown>,
  message = 'something',
): LatticeApiError {
  return new LatticeApiError({
    status: 400,
    code: code as never,
    message,
    method: 'POST',
    url: '/nodes',
    ...(details === undefined ? {} : { details }),
  });
}

describe('describeError', () => {
  it('branches on the domain code, never the status', () => {
    // Same status, different codes, different sentences.
    expect(describeError(apiError('unauthenticated'))).toContain('Not signed in');
    expect(describeError(apiError('forbidden', undefined, ''))).toContain('not allowed');
    expect(describeError(apiError('not_found'))).toContain('no longer exists');
  });

  it('keeps a 403 the server took the trouble to explain', () => {
    const denial =
      "write denied: dana is a contractor with no path grants, so write on 'Game.Combat.HUD' is not permitted";
    expect(describeError(apiError('forbidden', undefined, denial))).toBe(denial);
  });

  it('turns validStates into the list a user can act on', () => {
    const message = describeError(
      apiError('invalid_state', { validStates: ['requested', 'blockout', 'final'] }),
    );
    expect(message).toContain('requested, blockout, final');
  });

  it('renders a cycle as the chain, not as a constraint name', () => {
    const message = describeError(apiError('cycle', { cycle: ['A', 'B', 'C', 'A'] }));
    expect(message).toBe('That would create a cycle: A → B → C → A');
  });

  it('names the path already in use on a conflict', () => {
    expect(describeError(apiError('conflict', { existingPath: 'Game.Inventory' }))).toContain(
      'Game.Inventory',
    );
  });

  it('appends the registered kinds when validation carried them', () => {
    expect(
      describeError(apiError('validation', { validKinds: ['area', 'task'] }, 'unknown kind')),
    ).toContain('area, task');
  });

  it('falls back to the message, and then to a sentence, for anything else', () => {
    expect(describeError(apiError('internal', undefined, 'boom'))).toBe('boom');
    expect(describeError(new Error('plain'))).toBe('plain');
    expect(describeError('not an error')).toBe('Something went wrong.');
  });

  it('identifies an unauthenticated error whatever the transport said', () => {
    expect(isUnauthenticated(apiError('unauthenticated'))).toBe(true);
    expect(isUnauthenticated(apiError('forbidden'))).toBe(false);
    expect(isUnauthenticated(new Error('nope'))).toBe(false);
  });
});

describe('newIdempotencyKey', () => {
  it('is unique per call and carries the verb, so a server log reads', () => {
    const a = newIdempotencyKey('create');
    const b = newIdempotencyKey('create');
    expect(a).not.toBe(b);
    expect(a.startsWith('web-create-')).toBe(true);
  });
});
