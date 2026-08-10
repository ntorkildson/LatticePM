import { readString, STORAGE_KEYS, writeString } from '../lib/storage.js';

/**
 * Where the API is, and what credential we hold.
 *
 * Resolved at runtime rather than baked into the bundle, in this order: an explicit `?api=` in
 * the URL wins (which is how an end-to-end run points the app at a server on a random port), then
 * whatever was stored last, then the build-time default, then localhost. One build, many servers.
 */
export function resolveApiUrl(search: string = window.location.search): string {
  const fromQuery = new URLSearchParams(search).get('api');
  if (fromQuery !== null && fromQuery !== '') {
    writeString(STORAGE_KEYS.apiUrl, fromQuery);
    return fromQuery;
  }
  const stored = readString(STORAGE_KEYS.apiUrl);
  if (stored !== null && stored !== '') return stored;
  const built = import.meta.env.VITE_LATTICE_API as string | undefined;
  if (built !== undefined && built !== '') return built;
  return 'http://127.0.0.1:4000';
}

export interface Credential {
  token: string | undefined;
  /**
   * True when the user has explicitly chosen to run with no credential.
   *
   * Distinguished from "no token yet" so the UI can tell the difference between someone who has
   * not signed in and someone deliberately talking to a `LATTICE_AUTH_MODE=dev` server. The
   * second gets a visible warning strip; the first gets the sign-in screen.
   */
  devMode: boolean;
}

export function readCredential(): Credential {
  const token = readString(STORAGE_KEYS.token);
  const devMode = readString(STORAGE_KEYS.devMode) === 'true';
  return { token: token === null || token === '' ? undefined : token, devMode };
}

export function writeCredential(credential: Credential): void {
  writeString(STORAGE_KEYS.token, credential.token ?? null);
  writeString(STORAGE_KEYS.devMode, credential.devMode ? 'true' : null);
}
