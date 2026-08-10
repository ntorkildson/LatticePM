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
  /** A scoped API token. Omit only against a server in `LATTICE_AUTH_MODE=dev`. */
  token?: string;
  fetch?: FetchLike;
  /** Merged into every request. Useful for tracing headers. */
  headers?: Record<string, string>;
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

  constructor(options: HttpClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.#token = options.token;
    this.#headers = options.headers ?? {};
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
