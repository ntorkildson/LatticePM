import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Query, SearchResult } from '@lattice/schema';
import type { ResultBatch, SearchProvider } from '../src/search-seam.js';
import { createApiHarness, raw, type ApiHarness } from './helpers/harness.js';

/**
 * `/search` against the seam.
 *
 * `@lattice/search` is a separate workstream and is not a dependency of this package. What is
 * tested here is the contract the route holds up on both sides of that: it answers honestly
 * while nothing is mounted, and it forwards the parsed AST to whatever provider is injected —
 * without this package containing a second search implementation to disagree with the first.
 */
describe('search endpoint', () => {
  describe('with no provider mounted', () => {
    let h: ApiHarness;

    beforeAll(async () => {
      h = await createApiHarness({ realtime: false });
      await h.reset();
    });
    afterAll(async () => {
      await h.close();
    });

    it('answers 200 with an empty, explicitly unavailable result set', async () => {
      const response = await h.client.search('inven ui');
      expect(response).toEqual({
        results: [],
        cursor: null,
        providers: [],
        unavailable: true,
      });
    });

    it('still validates its query parameters', async () => {
      expect((await raw(h, 'GET', '/search')).status).toBe(400);
      expect((await raw(h, 'GET', '/search?q=x&limit=0')).status).toBe(400);
    });

    it('requires authentication like everything else', async () => {
      expect((await raw(h, 'GET', '/search?q=x', { token: null })).status).toBe(401);
    });
  });

  describe('with a provider injected', () => {
    let h: ApiHarness;
    const seen: { query: Query; limit: number }[] = [];

    const provider: SearchProvider = {
      id: 'test-provider',
      kinds: new Set(['node' as const]),
      index: async () => undefined,
      upsert: async () => undefined,
      delete: async () => undefined,
      async *query(q, opts): AsyncIterable<ResultBatch> {
        seen.push({ query: q, limit: opts.limit });
        const results: SearchResult[] = [
          {
            kind: 'node',
            id: '11111111-1111-4111-8111-111111111111',
            path: 'Game.Inventory',
            title: 'Inventory',
            score: 1,
            highlights: ['Inven'],
          },
        ];
        yield { providerId: 'test-provider', results, exhausted: true };
      },
    };

    beforeAll(async () => {
      h = await createApiHarness({
        realtime: false,
        search: provider,
        // Stands in for the §6.4 parser that ships with `@lattice/search`.
        parseQuery: (text) => ({ op: 'substr', value: text, ci: true }),
      });
      await h.reset();
    });
    afterAll(async () => {
      await h.close();
    });
    beforeEach(() => {
      seen.length = 0;
    });

    it('parses the query, forwards the AST, and merges the batches', async () => {
      const response = await h.client.search('inven', { limit: 10 });

      expect(response.unavailable).toBe(false);
      expect(response.providers).toEqual(['test-provider']);
      expect(response.results).toHaveLength(1);
      expect(response.results[0]).toMatchObject({ kind: 'node', path: 'Game.Inventory' });

      expect(seen).toEqual([{ query: { op: 'substr', value: 'inven', ci: true }, limit: 10 }]);
    });
  });
});
