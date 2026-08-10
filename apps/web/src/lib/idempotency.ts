/**
 * Idempotency keys.
 *
 * Every write in this app carries one. The key is minted where the user's *intent* is expressed —
 * the click — and then travels with the mutation variables, so a TanStack Query retry, an offline
 * replay, or a double-submit from an impatient double-click all present the same key and the
 * server performs one write. A key minted inside the mutation function would be a new key per
 * attempt, which is the same as having none.
 *
 * The shape is `<verb>-<uuid>`: the verb makes a server log readable, the UUID makes it unique.
 */
export function newIdempotencyKey(verb: string): string {
  return `web-${verb}-${randomId()}`;
}

function randomId(): string {
  const crypto = globalThis.crypto as Crypto | undefined;
  if (crypto?.randomUUID !== undefined) return crypto.randomUUID();
  if (crypto?.getRandomValues !== undefined) {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  }
  // Only reachable in an environment with no crypto at all. Uniqueness within one session is
  // enough for a key whose whole job is to make one user's retry idempotent.
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}
