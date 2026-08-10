import { apiErrorSchema, type ApiErrorCode } from '@lattice/schema';

/**
 * What every failed call throws.
 *
 * `code` is the domain code the server sent — `conflict`, `invalid_state`, `cycle` — not an HTTP
 * status, because a caller almost always wants to branch on what went wrong rather than on which
 * number the transport chose for it. The status is there when it is what you need.
 *
 * `details` is the structured half of the error: `validStates` on an `invalid_state`, the offending
 * `cycle` on a `cycle`, the existing path on a duplicate slug. It is the difference between
 * showing a user their options and showing them a sentence.
 */
export class LatticeApiError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode | 'transport';
  readonly details: Record<string, unknown>;
  readonly method: string;
  readonly url: string;

  constructor(input: {
    status: number;
    code: ApiErrorCode | 'transport';
    message: string;
    details?: Record<string, unknown>;
    method: string;
    url: string;
  }) {
    super(input.message);
    this.name = 'LatticeApiError';
    this.status = input.status;
    this.code = input.code;
    this.details = input.details ?? {};
    this.method = input.method;
    this.url = input.url;
  }

  /** True for the failures worth retrying: transport trouble and 5xx. Never for a 4xx. */
  get retryable(): boolean {
    return this.code === 'transport' || this.status >= 500;
  }
}

export function errorFromResponse(
  status: number,
  payload: unknown,
  method: string,
  url: string,
): LatticeApiError {
  const parsed = apiErrorSchema.safeParse(payload);
  if (parsed.success) {
    return new LatticeApiError({
      status,
      code: parsed.data.error.code,
      message: parsed.data.error.message,
      details: parsed.data.error.details,
      method,
      url,
    });
  }

  return new LatticeApiError({
    status,
    code: status === 401 ? 'unauthenticated' : 'internal',
    message:
      typeof payload === 'string' && payload !== ''
        ? payload
        : `${method} ${url} failed with status ${status}`,
    method,
    url,
  });
}
