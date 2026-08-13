import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgMessageProvider } from '../src/pg/message-provider.js';
import { parseQueryStrict } from '../src/parse/parse.js';
import { ProviderReadOnlyError, type ResultBatch, type SearchResult } from '../src/types.js';
import { compareResults } from '../src/rank.js';
import { SearchService } from '../src/merge.js';
import { LocalNodeProvider } from '../src/local/provider.js';
import { Params, planQuery } from '../src/pg/sql.js';
import {
  connectFixture,
  createBlockedEdge,
  createNode,
  createPrincipal,
  postMessage,
  truncate,
  type Fixture,
} from './helpers/pg-fixtures.js';

/**
 * The Postgres provider against a real Postgres 16 with ltree and pg_trgm.
 *
 * These tests exist to prove one claim: that the same `SearchProvider` interface and the same
 * query AST drive a client-side scan and a server-side SQL engine, without either one bending
 * the language to suit itself. Everything asserted below was parsed from the same grammar the
 * in-memory tests use.
 */

let fixture: Fixture;
let pool: pg.Pool;
let provider: PgMessageProvider;

const AT = (iso: string): Date => new Date(iso);
const NOW = Date.parse('2026-08-10T12:00:00.000Z');

const ids: Record<string, string> = {};

beforeAll(async () => {
  fixture = await connectFixture();
  pool = fixture.pool;
  await truncate(pool);

  ids.nate = await createPrincipal(pool, 'nate');
  ids.dana = await createPrincipal(pool, 'dana');

  ids.game = await createNode(pool, {
    path: 'Game',
    kind: 'area',
    workflow: 'basic',
    state: 'active',
  });
  ids.audio = await createNode(pool, {
    path: 'Game.Audio',
    kind: 'area',
    workflow: 'basic',
    state: 'active',
  });
  ids.mix = await createNode(pool, {
    path: 'Game.Audio.CombatMix',
    title: 'Combat mix',
    workflow: 'art-asset',
    state: 'blocked',
    facets: { discipline: ['audio'] },
    assignee: ids.dana,
    pm: ids.nate,
    objective: 'Mix the combat layer for the vertical slice.',
    progress: 40,
  });
  ids.inventory = await createNode(pool, {
    path: 'Game.Inventory',
    kind: 'area',
    workflow: 'basic',
    state: 'active',
  });
  ids.inventoryUi = await createNode(pool, {
    path: 'Game.Inventory.UI',
    title: 'Inventory UI',
    workflow: 'engineering',
    state: 'in_review',
    facets: { system: ['ui'], milestone: ['vertical-slice'], discipline: ['art'] },
  });
  ids.build = await createNode(pool, {
    path: 'Tech.Build',
    kind: 'area',
    workflow: 'basic',
    state: 'active',
  });
  ids.ci = await createNode(pool, {
    path: 'Tech.Build.CI',
    title: 'Continuous integration',
    workflow: 'engineering',
    state: 'merged',
  });
  ids.archived = await createNode(pool, {
    path: 'Tech.Build.Legacy',
    title: 'Legacy packer',
    workflow: 'engineering',
    state: 'dropped',
    archived: true,
  });

  await createBlockedEdge(pool, ids.ci, ids.mix);

  ids.m1 = await postMessage(pool, {
    channelId: ids.mix,
    authorId: ids.nate,
    text: 'the combat mix needs a drop shadow on the meters',
    createdAt: AT('2026-08-09T10:00:00Z'),
  });
  ids.m2 = await postMessage(pool, {
    channelId: ids.mix,
    authorId: ids.dana,
    text: 'running the FX_MU_014 pass tonight, then FX_EXPL_207',
    createdAt: AT('2026-08-08T10:00:00Z'),
  });
  ids.m3 = await postMessage(pool, {
    channelId: ids.inventoryUi,
    authorId: ids.nate,
    text: 'grid is 6x4 fixed, no scrolling inventory for VS',
    createdAt: AT('2026-07-14T09:12:00Z'),
    isDecision: true,
  });
  ids.m4 = await postMessage(pool, {
    channelId: ids.ci,
    authorId: ids.dana,
    text: 'submitted CL 812004 to fix the packaging step',
    createdAt: AT('2026-06-01T09:00:00Z'),
    messageClass: 'system',
  });
  ids.m5 = await postMessage(pool, {
    channelId: ids.ci,
    authorId: ids.nate,
    text: 'reply in thread about the packaging step',
    createdAt: AT('2026-06-01T10:00:00Z'),
    threadTs: ids.m4,
  });
  ids.m6 = await postMessage(pool, {
    channelId: ids.archived,
    authorId: ids.nate,
    text: 'this channel hangs off an archived node',
    createdAt: AT('2026-05-01T10:00:00Z'),
  });

  provider = new PgMessageProvider(pool);
});

afterAll(async () => {
  await fixture?.close();
});

async function run(
  source: string,
  target: PgMessageProvider = provider,
  options: Record<string, unknown> = {},
): Promise<{ results: SearchResult[]; batches: ResultBatch[] }> {
  const batches: ResultBatch[] = [];
  const results: SearchResult[] = [];
  for await (const batch of target.query(parseQueryStrict(source), { now: NOW, ...options })) {
    batches.push(batch);
    results.push(...batch.results);
  }
  results.sort(compareResults);
  return { results, batches };
}

async function texts(source: string, target?: PgMessageProvider): Promise<string[]> {
  const { results } = await run(source, target);
  return results.map((result) => result.id);
}

describe('the interface, on a server-side backend', () => {
  it('is read-only, because messages are written by the chat service', async () => {
    await expect(provider.index()).rejects.toThrow(ProviderReadOnlyError);
    await expect(provider.upsert()).rejects.toThrow(ProviderReadOnlyError);
    await expect(provider.delete()).rejects.toThrow(ProviderReadOnlyError);
    expect(provider.writable).toBe(false);
  });

  it('returns only message results', async () => {
    const { results } = await run('combat');
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((result) => result.kind === 'message')).toBe(true);
    expect(results.every((result) => result.providerId === 'messages-pg')).toBe(true);
  });

  it('carries the channel path and id on every result', async () => {
    const { results } = await run('drop shadow');
    expect(results[0]).toMatchObject({ path: 'Game.Audio.CombatMix', channelId: ids.mix });
  });
});

describe('literal substring, served by pg_trgm', () => {
  it('matches a partial word, which a tokenizer would not', async () => {
    expect(await texts('inven')).toEqual([ids.m3]);
    expect(await texts('scroll')).toEqual([ids.m3]);
  });

  it('is case-insensitive', async () => {
    expect(await texts('COMBAT MIX')).toEqual(await texts('combat mix'));
  });

  it('matches the phrase with its spaces', async () => {
    expect(await texts('"drop shadow"')).toEqual([ids.m1]);
    expect(await texts('"shadow drop"')).toEqual([]);
  });

  it('matches the channel path and title as well as the message text', async () => {
    // No message in that channel contains the word "inventory"; the channel does.
    const { results } = await run('inventory');
    expect(results.map((result) => result.id)).toContain(ids.m3);
  });

  it('escapes LIKE wildcards rather than letting them act as wildcards', async () => {
    // Unescaped, `%` would match every message in the database.
    expect(await texts('%')).toEqual([]);
    // Unescaped, `_` would match every message with at least one character. Escaped, it finds
    // the one message that literally contains an underscore.
    expect(await texts('_')).toEqual([ids.m2]);
  });
});

describe('stemmed word search, served by tsvector', () => {
  const fts = () => new PgMessageProvider(pool, { textMode: 'fts' });

  it('stems, so a different inflection of the same word still matches', async () => {
    // The text says `running`. `runs` is not a substring of it, but both stem to `run`, so only
    // the tsvector index finds this one.
    expect(await texts('runs', fts())).toEqual([ids.m2]);
    expect(await texts('runs')).toEqual([]);
  });

  it('does not do substrings, which is exactly why it is not the default', async () => {
    expect(await texts('inven', fts())).toEqual([]);
    expect(await texts('inven')).toEqual([ids.m3]);
  });
});

describe('regex, post-filtered because Postgres speaks a different dialect', () => {
  it('runs a real JavaScript RegExp over the candidates', async () => {
    const { results, batches } = await run('/\\bFX_[A-Z]{2,}_\\d{3}\\b/');
    expect(results.map((result) => result.id)).toEqual([ids.m2]);
    expect(batches.some((batch) => batch.postFiltered === true)).toBe(true);
  });

  it('declares the clause it could not push down', async () => {
    const { batches } = await run('/CL\\s*\\d{6,}/');
    const unsupported = batches.flatMap((batch) => batch.unsupported ?? []);
    expect(unsupported).toContainEqual({ op: 'regex', source: 'CL\\s*\\d{6,}', flags: '' });
  });

  it('combines a pushed-down filter with a post-filtered regex', async () => {
    expect(await texts('/CL\\s*\\d{6,}/ in:Tech.Build')).toEqual([ids.m4]);
    expect(await texts('/CL\\s*\\d{6,}/ in:Game.Audio')).toEqual([]);
  });

  it('is case-sensitive without the i flag', async () => {
    expect(await texts('/fx_mu/')).toEqual([]);
    expect(await texts('/fx_mu/i')).toEqual([ids.m2]);
  });

  it('reports nothing unsupported for a query that pushes down entirely', async () => {
    const { batches } = await run('in:Game.Audio');
    expect(batches.flatMap((batch) => batch.unsupported ?? [])).toEqual([]);
    expect(batches.every((batch) => batch.postFiltered !== true)).toBe(true);
  });
});

describe('field filters, pushed into SQL', () => {
  it('`in:` is ltree containment', async () => {
    expect(new Set(await texts('in:Tech.Build'))).toEqual(new Set([ids.m4, ids.m5]));
    expect(new Set(await texts('in:Game'))).toEqual(new Set([ids.m1, ids.m2, ids.m3]));
  });

  it('path globs are pushed down as a POSIX regex over path::text', async () => {
    expect(new Set(await texts('path:Game.*.CombatMix'))).toEqual(new Set([ids.m1, ids.m2]));
    expect(new Set(await texts('path:Game.**'))).toEqual(new Set([ids.m1, ids.m2, ids.m3]));
    expect(await texts('path:Game.*.UI')).toEqual([ids.m3]);
  });

  it('the two state filters behave as they do on the client', async () => {
    // `blocked` is a literal state of the art-asset workflow.
    expect(new Set(await texts('state:blocked'))).toEqual(new Set([ids.m1, ids.m2]));
    // `is:blocked` is the fixed category, which `merged` does not roll up to.
    expect(new Set(await texts('is:blocked'))).toEqual(new Set([ids.m1, ids.m2]));
    expect(new Set(await texts('is:done'))).toEqual(new Set([ids.m4, ids.m5]));
    expect(new Set(await texts('state:merged'))).toEqual(new Set([ids.m4, ids.m5]));
    // A state from a workflow this node does not use simply matches nothing.
    expect(await texts('state:in_review is:blocked')).toEqual([]);
  });

  it('`is:live` spans the three live categories', async () => {
    expect(new Set(await texts('is:live'))).toEqual(new Set([ids.m1, ids.m2, ids.m3]));
  });

  it('facets are matched with jsonb containment', async () => {
    expect(new Set(await texts('facet:discipline=audio'))).toEqual(new Set([ids.m1, ids.m2]));
    expect(await texts('facet:system=ui')).toEqual([ids.m3]);
    expect(new Set(await texts('facet:discipline'))).toEqual(new Set([ids.m1, ids.m2, ids.m3]));
  });

  /**
   * The regression this suite did not catch for a milestone.
   *
   * `Game.Inventory.UI` carries `discipline=art` in `node_facet`, and this asserted `[]` —
   * because both the projection and the push-down read `node.facets_resolved`, which was `{}` on
   * every row for want of anything to fill it. The node corpus had been moved onto the authored
   * rows to compensate, so the same filter meant two different things depending on whether the
   * question arrived at the client index or at `GET /search`.
   *
   * Migration 0007 closed it from the other end: the resolved column is real, both surfaces read
   * it again, and they agree. This assertion is unchanged because the answer is unchanged — the
   * node is tagged directly and nothing above it carries the value.
   */
  it('matches a tagged node through the resolved column', async () => {
    expect(await texts('facet:discipline=art')).toEqual([ids.m3]);
    // Multi-valued: the same node also carries `system=ui`, and either value matches.
    expect(await texts('facet:discipline=art facet:system=ui')).toEqual([ids.m3]);
    // A value nobody carries still matches nothing, which is the other half of the claim.
    expect(await texts('facet:discipline=nonesuch')).toEqual([]);
  });

  it('from, class, decisions, threads, and dates', async () => {
    expect(new Set(await texts('from:nate'))).toEqual(new Set([ids.m1, ids.m3, ids.m5]));
    expect(await texts('is:system')).toEqual([ids.m4]);
    expect(await texts('has:decision')).toEqual([ids.m3]);
    expect(await texts('has:thread')).toEqual([ids.m5]);
    expect(new Set(await texts('after:2026-08-01'))).toEqual(new Set([ids.m1, ids.m2]));
    expect(new Set(await texts('before:2026-07-01'))).toEqual(new Set([ids.m4, ids.m5]));
    expect(await texts('in:Game.Audio from:nate after:2026-07-01')).toEqual([ids.m1]);
  });

  it('reads created_at the same whether the executor parses timestamps or not', async () => {
    /**
     * `SqlExecutor` is a structural slice, so the provider does not get to assume node-postgres'
     * default type parsers are installed. Drizzle replaces them, and its raw query path hands
     * `timestamptz` back as `2026-08-10 19:13:53.111697+00` — a string. A provider that declared
     * the column `Date` and called `.getTime()` on it would return `NaN` for every recency
     * score and would throw on nothing, which is the worst possible failure mode.
     *
     * This is the same bug `listEvents` in `@lattice/core` shipped with; here it is a seam
     * rather than a call site, so it is asserted rather than reasoned about.
     */
    const stringlyTyped = {
      async query<R>(text: string, params: unknown[]): Promise<{ rows: R[] }> {
        const { rows } = await pool.query<Record<string, unknown>>(text, params);
        return {
          rows: rows.map((row) => ({
            ...row,
            created_at:
              row.created_at instanceof Date
                ? row.created_at.toISOString().replace('T', ' ').replace('Z', '+00')
                : row.created_at,
          })) as R[],
        };
      },
    };

    const viaStrings = new PgMessageProvider(stringlyTyped);
    expect(new Set(await texts('after:2026-08-01', viaStrings))).toEqual(new Set([ids.m1, ids.m2]));
    expect(new Set(await texts('before:2026-07-01', viaStrings))).toEqual(
      new Set([ids.m4, ids.m5]),
    );

    // The recency component is computed from `createdAt`, so a NaN would show up here even
    // though the date filters above are answered in SQL.
    const parsed = await run('in:Game', viaStrings);
    const native = await run('in:Game');
    expect(parsed.results.map((result) => result.id)).toEqual(
      native.results.map((result) => result.id),
    );
    for (const result of parsed.results) {
      expect(Number.isNaN(result.score)).toBe(false);
    }
    expect(parsed.results.map((result) => result.score)).toEqual(
      native.results.map((result) => result.score),
    );
  });

  it('pm: and has:pm, pushed into SQL like assignee:', async () => {
    expect(new Set(await texts('pm:nate'))).toEqual(new Set([ids.m1, ids.m2]));
    expect(await texts('pm:dana')).toEqual([]);
    expect(new Set(await texts('has:pm'))).toEqual(new Set([ids.m1, ids.m2]));
    const capabilities = new PgMessageProvider(pool).capabilities();
    expect(capabilities.has('field:pm')).toBe(true);
    expect(capabilities.has('has:pm')).toBe(true);
  });

  it('has:assignee, has:progress, has:objective, has:children', async () => {
    expect(new Set(await texts('has:assignee'))).toEqual(new Set([ids.m1, ids.m2]));
    expect(new Set(await texts('has:progress'))).toEqual(new Set([ids.m1, ids.m2]));
    expect(new Set(await texts('has:objective'))).toEqual(new Set([ids.m1, ids.m2]));
    expect(await texts('has:children')).toEqual([]);
  });

  it('answers has:blocker, which the client index cannot', async () => {
    expect(new Set(await texts('has:blocker'))).toEqual(new Set([ids.m1, ids.m2]));
    expect(new PgMessageProvider(pool).capabilities().has('has:blocker')).toBe(true);
    expect(new LocalNodeProvider().capabilities().has('has:blocker')).toBe(false);
  });

  it('negation and disjunction survive the round trip into SQL', async () => {
    expect(new Set(await texts('in:Game -facet:system=ui'))).toEqual(new Set([ids.m1, ids.m2]));
    expect(new Set(await texts('has:decision | is:system'))).toEqual(new Set([ids.m3, ids.m4]));
    expect(new Set(await texts('(from:nate | from:dana) in:Tech.Build'))).toEqual(
      new Set([ids.m4, ids.m5]),
    );
  });

  it('hides messages on archived nodes unless asked', async () => {
    expect(await texts('archived')).toEqual([]);
    const { results } = await run('archived', provider, { includeArchived: true });
    expect(results.map((result) => result.id)).toEqual([ids.m6]);
  });
});

/**
 * The planner has two corpora now, and the difference is exactly the columns only one of them has.
 *
 * These assertions are on the SQL text rather than on rows, because that is what the difference
 * IS: a node has no `m`, so `date:` has to read `n.updated_at` and `is:system` has to be
 * unsatisfiable rather than a reference to a table that is not in the FROM clause. Everything
 * that reads `n.` — path, facets, state, kind — is untouched, which is why one planner serves
 * both instead of two drifting apart.
 */
describe('planning against the node corpus (M4)', () => {
  function plan(source: string, target: 'message' | 'node') {
    const params = new Params();
    return planQuery(parseQueryStrict(source), {
      params,
      target,
      textMode: 'substring',
      textColumn: target === 'node' ? "coalesce(n.body, '')" : 'm.text',
    });
  }

  it('reads a date filter off the node for nodes and off the message for messages', () => {
    expect(plan('after:2026-07-01', 'node').sql).toContain('n.updated_at >=');
    expect(plan('after:2026-07-01', 'message').sql).toContain('m.created_at >=');
  });

  it('compiles message-only clauses to FALSE for nodes, not to unsupported', () => {
    // Unsatisfiable and unsupported are different answers. "Nothing matches" is the answer;
    // "I could not evaluate this" makes a caller warn.
    for (const source of ['is:system', 'has:decision', 'has:thread']) {
      const planned = plan(source, 'node');
      expect(planned.sql).toBe('FALSE');
      expect(planned.residual).toBeNull();
    }
  });

  it('searches a node’s own text, not a message body', () => {
    const sql = plan('inven', 'node').sql ?? '';
    expect(sql).toContain('n.path::text ILIKE');
    expect(sql).toContain('n.title ILIKE');
    expect(sql).toContain("coalesce(n.objective, '') ILIKE");
    expect(sql).not.toContain('m.');
  });

  it('NEVER PUSHES a lens: term, on either corpus', () => {
    for (const target of ['node', 'message'] as const) {
      const planned = plan('lens:Lens.UI', target);
      expect(planned.sql).toBeNull();
      expect(planned.residual).toEqual({
        op: 'field',
        field: 'lens',
        cmp: 'eq',
        value: 'Lens.UI',
      });
    }
  });

  it('keeps an unexpanded lens: term out of the pushed half of a conjunction', () => {
    const planned = plan('kind:task lens:Lens.UI', 'node');
    // The pushable half still narrows, and the reference comes back as a residual so a caller
    // reports it rather than presenting a superset as an answer.
    expect(planned.sql).toContain('lower(n.kind)');
    expect(planned.residual).toMatchObject({ field: 'lens' });
  });

  it('does not push a NEGATED unevaluable clause either, so it never narrows to nothing', () => {
    // The counterpart of the local matcher's `not` fix. This planner never had that bug and this
    // pins that it stays that way: a `not` whose child could not be planned comes back whole as a
    // residual rather than becoming `NOT <nothing>`. `evaluateLens` then uses `TRUE` for the
    // predicate and declares the clause, so `-lens:Lens.UI` is a superset with a note attached
    // rather than the confident empty list the browser index used to return.
    //
    // `-has:blocker` is not in this list on purpose: the server HAS the edge table, so that one
    // is answerable here and pushes as a real `NOT EXISTS`. It is only the browser index that
    // cannot evaluate it, which is why the two halves need different tests for the same rule.
    for (const source of ['-lens:Lens.UI', '-/CL\\s*\\d{6,}/']) {
      const planned = plan(source, 'node');
      expect(planned.sql).toBeNull();
      expect(planned.residual).toMatchObject({ op: 'not' });
    }

    // And the pushable half of a conjunction still narrows around it.
    const conjunction = plan('kind:task -lens:Lens.UI', 'node');
    expect(conjunction.sql).toContain('lower(n.kind)');
    expect(conjunction.sql).not.toContain('NOT');
    expect(conjunction.residual).toMatchObject({ op: 'not' });
  });
});

describe('ranking and streaming', () => {
  it('ranks a channel-path hit above a message-text hit', async () => {
    // `combatmix` is a whole path segment of one channel; `packaging` appears only in the body
    // of messages in another. The path hits take the top of the list.
    const { results } = await run('combatmix | packaging');
    expect([...results.slice(0, 2)].map((result) => result.id).sort()).toEqual(
      [ids.m1, ids.m2].sort(),
    );
    expect(results[0]!.components.map((component) => component.signal)).toContain('exactSegment');
    expect(results[results.length - 1]!.components.map((part) => part.signal)).toContain('body');
  });

  it('exposes score components that sum to the score', async () => {
    const { results } = await run('"drop shadow"');
    const sum = results[0]!.components.reduce((total, part) => total + part.weight, 0);
    expect(results[0]!.score).toBeCloseTo(sum, 10);
  });

  it('returns a snippet around the hit', async () => {
    const { results } = await run('"drop shadow"');
    expect(results[0]!.snippet).toContain('drop shadow');
  });

  it('streams in batches and marks the last one exhausted', async () => {
    const streaming = new PgMessageProvider(pool, { defaultBatchSize: 2 });
    const { batches, results } = await run('in:Game', streaming);
    expect(batches.length).toBeGreaterThan(1);
    expect(batches[batches.length - 1]!.exhausted).toBe(true);
    expect(results).toHaveLength(3);
  });

  it('honours a limit', async () => {
    const batches: ResultBatch[] = [];
    for await (const batch of provider.query(parseQueryStrict('in:Game'), { limit: 1, now: NOW })) {
      batches.push(batch);
    }
    expect(batches.flatMap((batch) => batch.results)).toHaveLength(1);
  });
});

describe('the merge layer', () => {
  it('merges node hits and message hits into one ranked list, nodes first at equal score', async () => {
    const local = new LocalNodeProvider();
    await local.index([
      {
        kind: 'node',
        id: ids.mix!,
        path: 'Game.Audio.CombatMix',
        title: 'Combat mix',
        nodeKind: 'task',
        state: 'blocked',
        stateCategory: 'blocked',
        facets: { discipline: ['audio'] },
        assignee: 'dana',
        pm: null,
        author: null,
        objective: null,
        updatedAt: Date.parse('2026-08-09T10:00:00Z'),
        archived: false,
      },
    ]);

    const service = new SearchService([local, provider]);
    const { results } = await service.collect(parseQueryStrict('combatmix'), { now: NOW });

    expect(results.map((result) => result.kind)).toEqual(['node', 'message', 'message']);
    expect(results[0]!.providerId).toBe('nodes-local');
  });

  it('keeps going when one provider fails', async () => {
    const broken = {
      id: 'broken',
      kinds: new Set<'node'>(['node']),
      writable: true,
      capabilities: () => new Set<never>(),
      index: async () => {},
      upsert: async () => {},
      delete: async () => {},
      // eslint-disable-next-line require-yield
      async *query(): AsyncIterable<ResultBatch> {
        throw new Error('provider is down');
      },
    };
    const service = new SearchService([broken, provider]);
    const { results } = await service.collect(parseQueryStrict('"drop shadow"'), { now: NOW });
    expect(results.map((result) => result.id)).toEqual([ids.m1]);
  });
});
