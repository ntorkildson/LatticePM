import type { ZodTypeAny, z } from 'zod';
import { LatticeApiError, errorFromResponse } from './errors.js';

/**
 * The transport half of the client.
 *
 * Two rules it holds to. Responses are parsed with the shared Zod schema, so a server that
 * changes a shape fails here with a readable message rather than three call sites later with
 * `undefined is not an object`. And a redirect is never followed silently: §7.3 makes `308` a
 * meaningful answer — the path you asked for is stale and here is the canonical one — so the
 * client surfaces it instead of hiding it behind a second request.
 */

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface HttpClientOptions {
  baseUrl: string;
  /** A scoped API token. Omit to use a session cookie, or against a server in dev mode. */
  token?: string;
  fetch?: FetchLike;
  /** Merged into every request. Useful for tracing headers. */
  headers?: Record<string, string>;
  /**
   * Keep session cookies across requests. Defaults to true, and does nothing in a browser.
   *
   * A browser already has a cookie jar, refuses to let script set a `Cookie` header, and does
   * not expose `set-cookie` to `fetch` at all — so this code is inert there and the real jar
   * does the work. Outside a browser there is no jar, so a Node CLI or a test that signs in with
   * `auth.login()` would otherwise get a session cookie it immediately discarded. Set it to
   * false for a client that must never carry a session, which is what "two clients, one signed
   * in and one not" needs in a test.
   */
  cookies?: boolean;
}

export interface RequestOptions {
  /** Sent as `Idempotency-Key`. A repeat with the same key replays the stored response. */
  idempotencyKey?: string;
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

export type QueryValue = string | number | boolean | bigint | undefined | null;

export interface TypedResponse<T> {
  status: number;
  data: T;
  headers: Headers;
}

export class HttpClient {
  readonly baseUrl: string;
  #token: string | undefined;
  readonly #fetch: FetchLike;
  readonly #headers: Record<string, string>;
  readonly #cookies: Map<string, string> | null;

  constructor(options: HttpClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.#token = options.token;
    this.#headers = options.headers ?? {};
    this.#cookies = options.cookies === false ? null : new Map();
    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (fetchImpl === undefined) {
      throw new Error('no fetch implementation available; pass one as `fetch`');
    }
    this.#fetch = fetchImpl.bind(globalThis) as FetchLike;
  }

  /** Swap the credential without rebuilding the client — token rotation, or a dev login. */
  setToken(token: string | undefined): void {
    this.#token = token;
  }

  get token(): string | undefined {
    return this.#token;
  }

  /** Forget every stored cookie. What signing out locally means when the server is unreachable. */
  clearCookies(): void {
    this.#cookies?.clear();
  }

  /**
   * Absorb `Set-Cookie` from a response.
   *
   * `getSetCookie()` is the only way to see more than one of them, and it does not exist in every
   * runtime — hence the fallback and the total absence of parsing beyond the first `;`. This is
   * not a cookie implementation: there is no domain matching, no path matching, and no expiry,
   * because it talks to exactly one `baseUrl` and the server sets exactly one cookie.
   */
  #absorbCookies(headers: Headers): void {
    if (this.#cookies === null) return;
    const withGetter = headers as Headers & { getSetCookie?: () => string[] };
    const raw =
      typeof withGetter.getSetCookie === 'function'
        ? withGetter.getSetCookie()
        : ((): string[] => {
            const single = headers.get('set-cookie');
            return single === null ? [] : [single];
          })();

    for (const entry of raw) {
      const pair = entry.split(';', 1)[0] ?? '';
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      // `maxAge=0` is how the server clears one; an empty value means the same thing.
      if (value === '' || /;\s*max-age=0\b/i.test(entry)) this.#cookies.delete(name);
      else this.#cookies.set(name, value);
    }
  }

  #cookieHeader(): string | null {
    if (this.#cookies === null || this.#cookies.size === 0) return null;
    return [...this.#cookies].map(([name, value]) => `${name}=${value}`).join('; ');
  }

  url(path: string, query?: Record<string, QueryValue>): string {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined || value === null) continue;
      search.set(key, String(value));
    }
    const suffix = search.toString();
    return `${this.baseUrl}${path}${suffix === '' ? '' : `?${suffix}`}`;
  }

  async request<S extends ZodTypeAny>(
    method: string,
    path: string,
    schema: S,
    init: {
      query?: Record<string, QueryValue>;
      body?: unknown;
      options?: RequestOptions;
      /** Statuses that are successes rather than errors. `308` for a stale path. */
      acceptStatuses?: number[];
    } = {},
  ): Promise<TypedResponse<z.infer<S>>> {
    const url = this.url(path, init.query);
    const headers: Record<string, string> = { accept: 'application/json', ...this.#headers };
    if (this.#token !== undefined) headers['authorization'] = `Bearer ${this.#token}`;
    const cookie = this.#cookieHeader();
    // A browser rejects this header outright and attaches its own; outside one there is no jar
    // to do it for us. See `HttpClientOptions.cookies`.
    if (cookie !== null) headers['cookie'] = cookie;
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    if (init.options?.idempotencyKey !== undefined) {
      headers['idempotency-key'] = init.options.idempotencyKey;
    }
    Object.assign(headers, init.options?.headers ?? {});

    let response: Response;
    try {
      response = await this.#fetch(url, {
        method,
        headers,
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        ...(init.options?.signal === undefined ? {} : { signal: init.options.signal }),
        // A 308 is an answer, not a detour: it says the path you used is an alias. Following it
        // would hide the one fact the caller needs in order to update what it stored.
        redirect: 'manual',
        // In a browser this is what makes the session cookie travel cross-origin at all. It only
        // works when the server names this origin in `LATTICE_CORS_ORIGINS` — see `app.ts`.
        credentials: 'include',
      });
    } catch (error) {
      throw new LatticeApiError({
        status: 0,
        code: 'transport',
        message: error instanceof Error ? error.message : 'network request failed',
        method,
        url,
      });
    }

    // Before the status check: a `401` that clears a stale session cookie is still telling us
    // something about the jar, and dropping it would leave the dead cookie in place forever.
    this.#absorbCookies(response.headers);

    const text = await response.text();
    const payload: unknown = text === '' ? undefined : safeJson(text);

    const accepted = init.acceptStatuses ?? [];
    if (!response.ok && !accepted.includes(response.status)) {
      throw errorFromResponse(response.status, payload ?? text, method, url);
    }

    return {
      status: response.status,
      data: schema.parse(payload) as z.infer<S>,
      headers: response.headers,
    };
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
