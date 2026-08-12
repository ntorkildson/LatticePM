import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Principal } from '@lattice/schema';
import type { z, ZodTypeAny } from 'zod';
import { ValidationError } from '@lattice/core';
import { toHttpError } from '../errors.js';
import { claim, complete, hashRequest, release } from '../idempotency.js';
import type { AppDeps } from '../deps.js';
import { extractBearer } from '../auth.js';

/**
 * One route definition, used twice.
 *
 * The same object registers the Fastify handler and generates the OpenAPI operation. That is the
 * whole anti-drift mechanism: there is no second description of a route to forget to update,
 * because the spec is generated from the value the server is running. §12's "CI fails on drift"
 * is satisfied structurally rather than by a comparison job.
 */

export type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

type Infer<S, Fallback> = S extends ZodTypeAny ? z.infer<S> : Fallback;

export interface ResponseSpec {
  status: number;
  schema: ZodTypeAny;
  description: string;
}

export interface RouteSpec<
  PS extends ZodTypeAny | undefined = undefined,
  QS extends ZodTypeAny | undefined = undefined,
  BS extends ZodTypeAny | undefined = undefined,
> {
  method: HttpMethod;
  /** Fastify form: `/nodes/:ref`, `/nodes/by-path/*`. Translated for OpenAPI. */
  url: string;
  operationId: string;
  summary: string;
  description?: string;
  tags: string[];
  params?: PS;
  query?: QS;
  body?: BS;
  /** First entry is the default success response. */
  responses: ResponseSpec[];
  /** Documented failure statuses. All carry the standard error envelope. */
  errors?: number[];
  /** Honours `Idempotency-Key`. Every write endpoint should. */
  idempotent?: boolean;
  /** Skips authentication. Health, readiness, and the spec itself. */
  isPublic?: boolean;
}

export interface RouteContext<
  PS extends ZodTypeAny | undefined,
  QS extends ZodTypeAny | undefined,
  BS extends ZodTypeAny | undefined,
> {
  params: Infer<PS, Record<string, string>>;
  query: Infer<QS, Record<string, unknown>>;
  body: Infer<BS, undefined>;
  principal: Principal;
  request: FastifyRequest;
  deps: AppDeps;
}

export interface RouteResult {
  status?: number;
  body: unknown;
  headers?: Record<string, string>;
}

export type RouteHandler<
  PS extends ZodTypeAny | undefined,
  QS extends ZodTypeAny | undefined,
  BS extends ZodTypeAny | undefined,
> = (ctx: RouteContext<PS, QS, BS>) => Promise<RouteResult>;

export interface RegisteredRoute {
  spec: RouteSpec<ZodTypeAny | undefined, ZodTypeAny | undefined, ZodTypeAny | undefined>;
}

/**
 * Collects route definitions and registers them with Fastify.
 *
 * Every handler goes through the same four steps in the same order — authenticate, validate,
 * idempotency, serialise — because a route that skips one is a security or correctness hole that
 * looks exactly like a route that does not.
 */
export class Router {
  readonly routes: RegisteredRoute[] = [];

  constructor(
    private readonly app: FastifyInstance,
    private readonly deps: AppDeps,
  ) {}

  add<
    PS extends ZodTypeAny | undefined = undefined,
    QS extends ZodTypeAny | undefined = undefined,
    BS extends ZodTypeAny | undefined = undefined,
  >(spec: RouteSpec<PS, QS, BS>, handler: RouteHandler<PS, QS, BS>): void {
    this.routes.push({
      spec: spec as RouteSpec<
        ZodTypeAny | undefined,
        ZodTypeAny | undefined,
        ZodTypeAny | undefined
      >,
    });

    this.app.route({
      method: spec.method,
      url: spec.url,
      handler: async (request: FastifyRequest, reply: FastifyReply) => {
        try {
          await this.#run(spec, handler, request, reply);
        } catch (error) {
          const mapped = toHttpError(error);
          if (mapped.status >= 500) {
            request.log.error({ err: error }, 'unhandled error');
          } else {
            request.log.debug({ err: error }, 'request failed');
          }
          await reply.status(mapped.status).send(mapped.body);
        }
      },
    });
  }

  async #run<
    PS extends ZodTypeAny | undefined,
    QS extends ZodTypeAny | undefined,
    BS extends ZodTypeAny | undefined,
  >(
    spec: RouteSpec<PS, QS, BS>,
    handler: RouteHandler<PS, QS, BS>,
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    // Header only. `?token=` is accepted on `/ws` because a browser WebSocket cannot set
    // headers; there is no such excuse for an HTTP request, and a credential in a query string
    // ends up in every access log between here and the client.
    const principal =
      spec.isPublic === true
        ? ANONYMOUS
        : await this.deps.authenticator.authenticate(extractBearer(request.headers.authorization));

    const params = (spec.params?.parse(request.params) ?? request.params) as Infer<
      PS,
      Record<string, string>
    >;
    const query = (spec.query?.parse(request.query) ?? request.query) as Infer<
      QS,
      Record<string, unknown>
    >;
    const body = spec.body?.parse(request.body) as Infer<BS, undefined>;

    const idempotencyKeyHeader = request.headers['idempotency-key'];
    const useIdempotency =
      spec.idempotent === true &&
      typeof idempotencyKeyHeader === 'string' &&
      idempotencyKeyHeader.trim() !== '';
    const key = useIdempotency ? idempotencyKeyHeader.trim() : null;

    if (key !== null) {
      if (key.length > 255) {
        throw new ValidationError('Idempotency-Key must be at most 255 characters', {
          length: key.length,
        });
      }
      const outcome = await claim(this.deps.db, {
        principalId: principal.id,
        key,
        requestHash: hashRequest(spec.method, request.url, request.body ?? null),
        method: spec.method,
        path: request.url,
      });

      if (outcome.kind === 'replay') {
        await reply.status(outcome.status).header('Idempotency-Replay', 'true').send(outcome.body);
        return;
      }
      if (outcome.kind === 'mismatch') {
        await reply.status(409).send({
          error: {
            code: 'conflict',
            message: `Idempotency-Key '${key}' was already used with a different request body`,
            details: { key },
          },
        });
        return;
      }
      if (outcome.kind === 'in_progress') {
        await reply.status(409).send({
          error: {
            code: 'conflict',
            message: `a request with Idempotency-Key '${key}' is still in flight`,
            details: { key },
          },
        });
        return;
      }
    }

    let result: RouteResult;
    try {
      result = await handler({ params, query, body, principal, request, deps: this.deps });
    } catch (error) {
      if (key !== null) await release(this.deps.db, { principalId: principal.id, key });
      throw error;
    }

    const status = result.status ?? spec.responses[0]!.status;
    const responseSpec = spec.responses.find((r) => r.status === status) ?? spec.responses[0]!;
    // Parsing on the way out is what keeps the generated document honest: a handler that returns
    // a shape the spec does not describe fails here rather than in a client six weeks later.
    const serialised = responseSpec.schema.parse(result.body);

    if (key !== null) {
      await complete(this.deps.db, {
        principalId: principal.id,
        key,
        status,
        body: serialised,
      });
    }

    for (const [name, value] of Object.entries(result.headers ?? {})) {
      void reply.header(name, value);
    }
    await reply.status(status).send(serialised);
  }
}

/**
 * The principal a public route runs as.
 *
 * Public routes never call the service layer, so this is never handed to `authorize()`. It
 * exists so the handler signature does not need an optional principal, which would push a null
 * check into every authenticated handler to serve three that are not.
 */
const ANONYMOUS: Principal = {
  id: '00000000-0000-0000-0000-000000000000',
  kind: 'service',
  handle: 'anonymous',
  displayName: 'Anonymous',
  /** The least capable role there is. Nothing ever asks, and if something starts asking it should
   *  get the answer that grants nothing rather than the answer that reads well. */
  role: 'contractor',
  createdAt: new Date(0),
  disabledAt: null,
};
