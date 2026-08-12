import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { toOpenApiPath } from '../src/http/openapi.js';
import { createApiHarness, raw, type ApiHarness } from './helpers/harness.js';

/**
 * The generated document.
 *
 * §12 asks that the spec be generated from the same Zod schemas the server validates with, and
 * that CI fail on drift. The generation removes most of that class of bug by construction — the
 * document is built from the `RouteSpec` values that registered the handlers — so what is left
 * to check is that every registered route made it in, and that the document is well formed
 * enough for a generator to consume.
 */
describe('openapi', () => {
  let h: ApiHarness;

  beforeAll(async () => {
    h = await createApiHarness({ realtime: false });
    await h.reset();
  });
  afterAll(async () => {
    await h.close();
  });

  it('describes every registered route', async () => {
    const document = h.server.openApiDocument();
    const paths = document['paths'] as Record<string, Record<string, unknown>>;

    for (const { spec } of h.server.routes) {
      const path = toOpenApiPath(spec.url);
      expect(paths[path], `${spec.method} ${spec.url} missing from the spec`).toBeDefined();
      expect(paths[path]![spec.method.toLowerCase()]).toBeDefined();
    }

    const operationCount = Object.values(paths).reduce(
      (total, methods) => total + Object.keys(methods).length,
      0,
    );
    expect(operationCount).toBe(h.server.routes.length);
  });

  it('is served publicly as OpenAPI 3.1 with unique operation ids', async () => {
    const response = await raw(h, 'GET', '/openapi.json', { token: null });
    expect(response.status).toBe(200);

    const document = response.body as Record<string, unknown>;
    expect(document['openapi']).toBe('3.1.0');

    const paths = document['paths'] as Record<string, Record<string, { operationId: string }>>;
    const ids = Object.values(paths).flatMap((methods) =>
      Object.values(methods).map((operation) => operation.operationId),
    );
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain('getNodeByPath');
    expect(ids).toContain('listEvents');
  });

  it('marks authenticated operations as requiring a bearer token, and health as not', async () => {
    const document = h.server.openApiDocument();
    const paths = document['paths'] as Record<string, Record<string, { security?: unknown[] }>>;

    expect(paths['/nodes']!['post']!.security).toEqual([{ bearerAuth: [] }, { sessionCookie: [] }]);
    expect(paths['/health']!['get']!.security).toBeUndefined();
  });

  it('documents the idempotency header on writes and the 308 on the by-path read', async () => {
    const document = h.server.openApiDocument();
    const paths = document['paths'] as Record<
      string,
      Record<string, { parameters?: { name: string }[]; responses: Record<string, unknown> }>
    >;

    const createNode = paths['/nodes']!['post']!;
    expect(createNode.parameters?.map((p) => p.name)).toContain('Idempotency-Key');
    expect(Object.keys(createNode.responses).sort()).toEqual([
      '201',
      '400',
      '401',
      '403',
      '404',
      '409',
      '422',
    ]);

    expect(Object.keys(paths['/nodes/by-path/{path}']!['get']!.responses)).toContain('308');
  });

  it('turns Zod schemas into JSON Schema, including the wire encodings', async () => {
    const document = h.server.openApiDocument();
    const paths = document['paths'] as Record<string, Record<string, unknown>>;
    const listEvents = paths['/events']!['get'] as {
      responses: Record<
        string,
        { content: { 'application/json': { schema: Record<string, unknown> } } }
      >;
    };

    const schema = listEvents.responses['200']!.content['application/json'].schema;
    const properties = schema['properties'] as Record<string, Record<string, unknown>>;
    const events = properties['events'] as { items: { properties: Record<string, unknown> } };

    // `seq` is documented as a string, which is what the wire actually carries — a JSON number
    // would be a precision bug at 2^53 on the one value every client stores.
    expect(events.items.properties['seq']).toMatchObject({ type: 'string' });
    expect(events.items.properties['at']).toMatchObject({ type: 'string', format: 'date-time' });
  });

  it('serves a self-contained docs page that needs no network', async () => {
    const response = await fetch(`${h.baseUrl}/docs`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');

    const html = await response.text();
    expect(html).toContain('/nodes/{ref}/tree');
    expect(html).toContain('Lattice API');
    // No CDN, no external script, nothing to break when someone is offline.
    expect(html).not.toContain('<script');
    expect(html).not.toMatch(/https?:\/\/(?!127\.0\.0\.1)/);
  });

  it('translates fastify route syntax to OpenAPI path templates', () => {
    expect(toOpenApiPath('/nodes/:ref/tree')).toBe('/nodes/{ref}/tree');
    expect(toOpenApiPath('/nodes/by-path/*')).toBe('/nodes/by-path/{path}');
    expect(toOpenApiPath('/facet-keys/:key/values')).toBe('/facet-keys/{key}/values');
  });
});
