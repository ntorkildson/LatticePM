import { zodToJsonSchema } from 'zod-to-json-schema';
import type { ZodTypeAny } from 'zod';
import { apiErrorSchema } from '@lattice/schema';
import type { RegisteredRoute } from './route.js';

/**
 * OpenAPI 3.1, generated from the Zod schemas the server validates with.
 *
 * The document is produced from the same `RouteSpec` values that registered the handlers, so
 * "the spec describes the implementation" is not a check that can fail — there is nothing else
 * for it to describe. §12 asks for a drift check in CI; this removes the class of drift the
 * check would look for, and the test suite asserts the document covers every registered route.
 *
 * 3.1 rather than 3.0 because 3.1's schema dialect *is* JSON Schema, so a Zod union with a null
 * branch comes out as `type: [..., "null"]`-equivalent rather than 3.0's bespoke `nullable`
 * keyword, and nothing has to be lossily rewritten on the way out.
 */

export interface OpenApiOptions {
  version: string;
  title?: string;
  description?: string;
  servers?: { url: string; description?: string }[];
}

type JsonObject = Record<string, unknown>;

/** `/nodes/:ref` → `/nodes/{ref}`, `/nodes/by-path/*` → `/nodes/by-path/{path}`. */
export function toOpenApiPath(url: string): string {
  return url
    .split('/')
    .map((segment) => {
      if (segment.startsWith(':')) return `{${segment.slice(1)}}`;
      if (segment === '*') return '{path}';
      return segment;
    })
    .join('/');
}

function pathParameterNames(url: string): string[] {
  return url
    .split('/')
    .flatMap((segment) =>
      segment.startsWith(':') ? [segment.slice(1)] : segment === '*' ? ['path'] : [],
    );
}

/**
 * Schemas are inlined rather than `$ref`-ed.
 *
 * The wire schemas are small and the document is read by generators and by humans; a `$ref` per
 * field buys deduplication at the cost of every reader resolving pointers. The one thing to
 * watch is that nothing recursive is ever put in a request or response shape — the §6.4 query
 * AST is recursive, and it is deliberately not part of any route's schema.
 */
function schemaFor(schema: ZodTypeAny): JsonObject {
  return zodToJsonSchema(schema, { $refStrategy: 'none', target: 'jsonSchema7' }) as JsonObject;
}

/**
 * Split a query schema into individual OpenAPI parameters.
 *
 * OpenAPI describes query strings one parameter at a time, while Zod describes them as one
 * object. Walking the generated object's properties keeps the two in step without a second
 * declaration of each parameter's type.
 */
function queryParameters(schema: ZodTypeAny): JsonObject[] {
  const generated = schemaFor(schema);
  const properties = (generated['properties'] ?? {}) as Record<string, JsonObject>;
  const required = new Set((generated['required'] as string[] | undefined) ?? []);

  return Object.entries(properties).map(([name, property]) => ({
    name,
    in: 'query',
    required: required.has(name),
    ...(property['description'] === undefined ? {} : { description: property['description'] }),
    schema: property,
  }));
}

const ERROR_DESCRIPTIONS: Record<number, string> = {
  400: 'Request validation failed.',
  401: 'Missing, unknown, revoked, or expired bearer token.',
  403: 'The principal may not perform this action.',
  404: 'No such node, workflow, edge, or facet key.',
  409: 'Conflicts with existing data: a duplicate slug, a `blocks` cycle, or a reused idempotency key with a different body.',
  422: 'The request is well-formed but the workflow rejects it: unknown state, or a transition the workflow does not allow.',
  500: 'Unhandled server error.',
};

export function buildOpenApiDocument(
  routes: readonly RegisteredRoute[],
  options: OpenApiOptions,
): JsonObject {
  const paths: Record<string, JsonObject> = {};

  for (const { spec } of routes) {
    const path = toOpenApiPath(spec.url);
    const operation: JsonObject = {
      operationId: spec.operationId,
      summary: spec.summary,
      tags: spec.tags,
      ...(spec.description === undefined ? {} : { description: spec.description }),
    };

    const parameters: JsonObject[] = pathParameterNames(spec.url).map((name) => ({
      name,
      in: 'path',
      required: true,
      schema: { type: 'string' },
    }));

    if (spec.query !== undefined) parameters.push(...queryParameters(spec.query));

    if (spec.idempotent === true) {
      parameters.push({
        name: 'Idempotency-Key',
        in: 'header',
        required: false,
        description:
          'Replays the stored response for a repeat of the same request; 409 if the same key arrives with a different body. Retained for 24 hours.',
        schema: { type: 'string', maxLength: 255 },
      });
    }

    if (parameters.length > 0) operation['parameters'] = parameters;

    if (spec.body !== undefined) {
      operation['requestBody'] = {
        required: true,
        content: { 'application/json': { schema: schemaFor(spec.body) } },
      };
    }

    const responses: JsonObject = {};
    for (const response of spec.responses) {
      responses[String(response.status)] = {
        description: response.description,
        content: { 'application/json': { schema: schemaFor(response.schema) } },
      };
    }
    for (const status of spec.errors ?? []) {
      responses[String(status)] = {
        description: ERROR_DESCRIPTIONS[status] ?? 'Error.',
        content: { 'application/json': { schema: schemaFor(apiErrorSchema) } },
      };
    }
    operation['responses'] = responses;

    // Two schemes, listed as alternatives (an array of requirement objects is an OR): a bearer
    // `api_token`, or the session cookie a browser gets from signing in. Both are valid at every
    // authenticated route, which is the whole point of adding sessions as a second credential
    // rather than as a replacement.
    if (spec.isPublic !== true) {
      operation['security'] = [{ bearerAuth: [] }, { sessionCookie: [] }];
    }

    paths[path] = { ...(paths[path] ?? {}), [spec.method.toLowerCase()]: operation };
  }

  return {
    openapi: '3.1.0',
    info: {
      title: options.title ?? 'Lattice API',
      version: options.version,
      description:
        options.description ??
        'Hierarchical task management. Every node is addressable by immutable UUID and by mutable dot path; a request against a stale path answers 308 with the canonical one. Writes accept `Idempotency-Key`. `GET /events` and the `/ws` socket carry the same event shape and the same `event.seq` cursor.',
    },
    ...(options.servers === undefined ? {} : { servers: options.servers }),
    paths,
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description:
            'A scoped API token (§7.5). `/ws` additionally accepts `?token=` because a browser WebSocket cannot set headers.',
        },
        sessionCookie: {
          type: 'apiKey',
          in: 'cookie',
          name: 'lattice_session',
          description:
            'An httpOnly, SameSite=Lax session cookie, set by `POST /auth/login` and `POST /auth/register`. A browser attaches it automatically, including to the `/ws` upgrade; no client code ever reads it.',
        },
      },
    },
    tags: [
      { name: 'nodes', description: 'The tree: read, create, patch, move, archive.' },
      { name: 'facets', description: 'Aspect tagging and the facet vocabulary.' },
      { name: 'edges', description: 'The dependency overlay graph.' },
      { name: 'workflows', description: 'User-defined state machines (D2).' },
      { name: 'registry', description: 'Node kinds.' },
      {
        name: 'chat',
        description:
          'A node’s channel: messages, threads, `#path` references, pinned Decisions, the descendant digest, and read state.',
      },
      { name: 'events', description: 'The cursored change feed.' },
      {
        name: 'proposals',
        description:
          'The human-confirmation gate (§8.5): what an agent’s destructive call becomes, and how a human approves or rejects it.',
      },
      {
        name: 'tokens',
        description:
          'API tokens and their path scopes. A scope attenuates one credential; it never widens a principal.',
      },
      { name: 'search', description: 'Query language of §6.4.' },
      { name: 'system', description: 'Health, readiness, and this document.' },
      { name: 'auth', description: 'Registration, sessions, passwords, and invites.' },
      { name: 'principals', description: 'Who exists, their roles, and their availability.' },
      { name: 'grants', description: 'Per-subtree grants: what widens a contractor.' },
    ],
  };
}
