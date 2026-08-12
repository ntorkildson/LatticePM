import type { CookieSerializeOptions } from '@fastify/cookie';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Principal, Session } from '@lattice/schema';
import type { z, ZodTypeAny } from 'zod';
import { ValidationError, type Caller } from '@lattice/core';
import { toHttpError, UnauthenticatedError } from '../errors.js';
import { claim, complete, hashRequest, release } from '../idempotency.js';
import type { AppDeps } from '../deps.js';
import { extractBearer, type AuthenticatedCaller } from '../auth.js';
import { SESSION_COOKIE, clearedCookieOptions, extractSessionCookie } from '../session-cookie.js';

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
  /**
   * Skips authentication.
   *
   * Only the operations named in `PUBLIC_OPERATIONS` may set this, and `Router.add` throws at
   * registration time if anything else does. That is the difference between "these five routes
   * happen to be public" and "these five routes are the public ones": a sixth cannot become
   * public by somebody copying a route object, because the server will refuse to start.
   */
  isPublic?: boolean;
}

/**
 * Every route that may be reached without a credential. There are five, and there is a reason
 * for each one.
 *
 *   health, ready       liveness and readiness probes, which run before anything has a token
 *   authStatus          the pre-sign-in probe: is this instance claimed, is it in dev mode. Two
 *                       booleans and nothing else — deliberately not "does the handle nate
 *                       exist", which would be an enumeration oracle
 *   register, login     the operations that PRODUCE a credential and therefore cannot require one
 *
 * `/openapi.json` and `/docs` are also unauthenticated, but they are registered directly on
 * Fastify rather than through this Router — a document that describes the routes cannot be one
 * of them without describing itself.
 */
export const PUBLIC_OPERATIONS: ReadonlySet<string> = new Set([
  'health',
  'ready',
  'authStatus',
  'register',
  'login',
]);

export interface RouteContext<
  PS extends ZodTypeAny | undefined,
  QS extends ZodTypeAny | undefined,
  BS extends ZodTypeAny | undefined,
> {
  params: Infer<PS, Record<string, string>>;
  query: Infer<QS, Record<string, unknown>>;
  body: Infer<BS, undefined>;
  /**
   * Who is calling AND how far their credential reaches. Pass this to every service method.
   *
   * There is deliberately no `principal` field on this context. `LatticeService` takes an
   * `Actor`, and a bare `Principal` is a legal `Actor` that means "no attenuation" — so a
   * handler with both in scope can drop a token's path scope by typing the shorter word, with
   * no type error anywhere. With only `caller` in scope the un-attenuated call has to be
   * spelled `caller.principal`, which is visible in review and is exactly what
   * `apps/server/test/caller-audit.test.ts` scans the source for.
   *
   * Reading `caller.principal` for IDENTITY is fine and expected — encoding it, comparing it to
   * a row's owner, using its id. That is not a service call and drops nothing.
   */
  caller: Caller;
  /**
   * The session this call arrived on, or null.
   *
   * Null for a bearer token and for dev mode. A handler that needs "which session am I" — logout,
   * change-password, the session list's `currentSessionId` — reads this rather than looking one
   * up, because there is nothing to look one up by.
   */
  session: Session | null;
  request: FastifyRequest;
  deps: AppDeps;
}

/**
 * A cookie to write on the way out.
 *
 * Route handlers do not get a `reply` — that is what keeps them three lines and keeps response
 * shaping in one place — so a handler that needs to set a cookie says so as data and the Router
 * serialises it through `@fastify/cookie`.
 */
export type CookieDirective =
  | { action: 'set'; name: string; value: string; options: CookieSerializeOptions }
  | { action: 'clear'; name: string; options: CookieSerializeOptions };

export interface RouteResult {
  status?: number;
  body: unknown;
  headers?: Record<string, string>;
  cookies?: CookieDirective[];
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
    if (spec.isPublic === true && !PUBLIC_OPERATIONS.has(spec.operationId)) {
      throw new Error(
        `route '${spec.operationId}' is marked isPublic but is not in PUBLIC_OPERATIONS ` +
          `(apps/server/src/http/route.ts). Making a route unauthenticated is a decision that ` +
          `belongs in that list, next to the reason each of the others is on it.`,
      );
    }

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
    // A bearer header or a session cookie. `?token=` is accepted on `/ws` because a browser
    // WebSocket cannot set headers; there is no such excuse for an HTTP request, and a credential
    // in a query string ends up in every access log between here and the client.
    let caller: AuthenticatedCaller;
    if (spec.isPublic === true) {
      caller = { principal: ANONYMOUS, scope: null, session: null };
    } else {
      try {
        caller = await this.deps.authenticator.authenticate({
          bearer: extractBearer(request.headers.authorization),
          sessionToken: extractSessionCookie(request),
        });
      } catch (error) {
        // A cookie that no longer resolves is dead weight the browser would otherwise present on
        // every request until it expires. Clearing it here turns a permanent 401 into a sign-in.
        if (error instanceof UnauthenticatedError && extractSessionCookie(request) !== null) {
          void reply.clearCookie(SESSION_COOKIE, clearedCookieOptions(request));
        }
        throw error;
      }
    }
    // Identity, for the two things below that are about WHO rather than about what they may do:
    // the idempotency record's owner, and the log line on a failure.
    const principal = caller.principal;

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
      result = await handler({
        params,
        query,
        body,
        // `AuthenticatedCaller` IS a `Caller`, so this is the value the service wants, unchanged.
        caller,
        session: caller.session,
        request,
        deps: this.deps,
      });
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
    // After the idempotency record, on purpose: a replayed response reproduces the stored body
    // and status but must NOT reissue a session cookie, because the secret it carried belongs to
    // the request that first ran.
    for (const cookie of result.cookies ?? []) {
      if (cookie.action === 'set') {
        void reply.setCookie(cookie.name, cookie.value, cookie.options);
      } else {
        void reply.clearCookie(cookie.name, cookie.options);
      }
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
