/**
 * Local persistence, with every read defended.
 *
 * `localStorage` throws in a private window, in a sandboxed iframe, and when the quota is full.
 * A tree that will not render because expansion state could not be read is a worse failure than
 * a tree that opens collapsed, so every accessor here degrades to a default rather than throwing.
 */

const PREFIX = 'lattice.';

export function readString(key: string): string | null {
  try {
    return window.localStorage.getItem(PREFIX + key);
  } catch {
    return null;
  }
}

export function writeString(key: string, value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(PREFIX + key);
    else window.localStorage.setItem(PREFIX + key, value);
  } catch {
    /* A browser that will not store is not a reason to stop working. */
  }
}

export function readJson<T>(key: string, fallback: T): T {
  const raw = readString(key);
  if (raw === null) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function writeJson(key: string, value: unknown): void {
  try {
    writeString(key, JSON.stringify(value));
  } catch {
    /* Circular or too large; neither is worth a crash. */
  }
}

export const STORAGE_KEYS = {
  token: 'token',
  devMode: 'devMode',
  apiUrl: 'apiUrl',
  expanded: 'tree.expanded',
  searchHistory: 'search.history',
  syntaxHelp: 'search.syntaxHelp',
} as const;
