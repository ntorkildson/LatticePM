import type { LatticeService, NodeQueryClause } from '@lattice/core';
import { STATE_CATEGORIES, type Principal, type Query, type SearchResult } from '@lattice/schema';
import type { StateCategory } from '@lattice/schema';
import {
  UnsupportedClauseError,
  type QueryOptions,
  type ResultBatch,
  type SearchProvider,
} from './seam.js';

/**
 * The interim node provider: §6.4 AST in, `LatticeService.queryNodes` out.
 *
 * It exists because `packages/search` is on another branch and an MCP `search` tool that returns
 * nothing is a tool an agent stops calling. It is NOT a second search engine, and the line is
 * worth stating precisely, because the next person will be tempted to blur it:
 *
 *   - It owns no index, no matching, and no ranking. Every predicate is a WHERE clause in
 *     `packages/core/src/query.ts`, which is one structured read, not a text engine.
 *   - It has no message corpus. §6.2 puts messages on the server behind `tsvector`; D3 puts chat
 *     out of M1 entirely. So `kinds` is `{node}` and it says so.
 *   - Anything it cannot express, it REFUSES (`UnsupportedClauseError`) rather than evaluating a
 *     smaller query and returning a plausible wrong answer. That is §6.1's rule, and it is the
 *     whole reason this can be swapped out without an audit of what agents came to rely on.
 *
 * TO SWAP IN THE REAL PROVIDER: delete this file, add `@lattice/search`, and pass its provider
 * and parser to `createMcpServer({ search, parseQuery })`. The `search` tool, its arguments, and
 * its output do not change.
 */

const SUPPORTED = [
  'substring and phrase terms',
  'negation with -',
  'path: (glob or subtree)',
  'in:',
  'state:',
  'kind:',
  'assignee:',
  'facet:k=v',
  'is:open|active|blocked|done|dropped',
  'has:assignee|objective|children|blockers',
];

function isCategory(value: string): value is StateCategory {
  return (STATE_CATEGORIES as readonly string[]).includes(value);
}

/**
 * §6.4 globs to ltree `lquery`.
 *
 * `*` is one segment and `**` is any depth in the query language; in `lquery` a bare `*` already
 * means "any number of labels", so the two swap places. Getting this backwards silently returns
 * the wrong subtree, which is the kind of bug nobody notices for a month.
 */
function globToLquery(pattern: string): string {
  return pattern
    .split('.')
    .map((segment) => (segment === '**' ? '*' : segment === '*' ? '*{1}' : segment))
    .join('.');
}

interface Translation {
  clauses: NodeQueryClause[];
  unsupported: string[];
}

function translate(query: Query, negated: boolean, out: Translation): void {
  switch (query.op) {
    case 'and':
      if (negated) {
        // De Morgan turns this into a disjunction, and disjunction is the thing this cannot do.
        out.unsupported.push('negated group');
        return;
      }
      for (const term of query.terms) translate(term, false, out);
      return;

    case 'or':
      out.unsupported.push('| (or)');
      return;

    case 'not':
      translate(query.term, !negated, out);
      return;

    case 'regex':
      // §6.2 gives regex to the client-side node index, where a real JavaScript RegExp runs.
      // Postgres `~` is a different dialect and pretending otherwise would return subtly
      // different matches from the engine that is about to replace this one.
      out.unsupported.push('/regex/');
      return;

    case 'substr':
    case 'phrase':
      out.clauses.push({ text: query.value, negated });
      return;

    case 'glob':
      out.clauses.push({ pathGlob: globToLquery(query.pattern), negated });
      return;

    case 'field':
      translateField(query.field, query.value, negated, out);
      return;

    default:
      out.unsupported.push(JSON.stringify(query));
  }
}

function translateField(field: string, value: string, negated: boolean, out: Translation): void {
  switch (field) {
    case 'path':
      // A wildcard-free `path:` means the node and everything under it. An agent that writes
      // `path:Game.Inventory` wants the inventory work, not one row; `path:Game.Inventory.*` is
      // how you ask for the children alone.
      out.clauses.push(
        /[*]/.test(value) ? { pathGlob: globToLquery(value), negated } : { inPath: value, negated },
      );
      return;

    case 'in':
      out.clauses.push({ inPath: value, negated });
      return;

    case 'state':
      // D2: states are user-defined and categories are fixed. A query for one of the five
      // category names means the category, so `state:done` still works across a studio whose
      // engineering workflow calls it `merged`.
      out.clauses.push(
        isCategory(value) ? { category: value, negated } : { state: value, negated },
      );
      return;

    case 'kind':
      out.clauses.push({ kind: value, negated });
      return;

    case 'assignee':
      out.clauses.push({ assignee: value, negated });
      return;

    case 'facet': {
      const eq = value.indexOf('=');
      out.clauses.push(
        eq === -1
          ? { facet: { key: value }, negated }
          : { facet: { key: value.slice(0, eq), value: value.slice(eq + 1) }, negated },
      );
      return;
    }

    case 'is':
      if (value === 'open') {
        // §6.4: `is:open` is "not done, not dropped", which is two negations and not the
        // `open` category. Spelling it out here keeps the difference from becoming folklore.
        out.clauses.push({ category: 'done', negated: !negated });
        out.clauses.push({ category: 'dropped', negated: !negated });
        return;
      }
      if (isCategory(value)) {
        out.clauses.push({ category: value, negated });
        return;
      }
      out.unsupported.push(`is:${value}`);
      return;

    case 'has':
      switch (value) {
        case 'assignee':
          out.clauses.push({ assigned: !negated });
          return;
        case 'objective':
          out.clauses.push({ hasObjective: !negated });
          return;
        case 'children':
          out.clauses.push({ hasChildren: !negated });
          return;
        case 'blockers':
        case 'blocker':
          out.clauses.push({ hasBlockers: !negated });
          return;
        default:
          // `has:decision` is the notable one: decisions are pinned messages, and chat is not
          // in M1 (D3). Refusing is right — there is nothing to match, not zero matches.
          out.unsupported.push(`has:${value}`);
          return;
      }

    case 'from':
    case 'after':
    case 'before':
      // Message-corpus and time filters. §6.2 puts messages server-side behind `tsvector`; there
      // is no message corpus in M1 to filter.
      out.unsupported.push(`${field}:`);
      return;

    default:
      out.unsupported.push(`${field}:`);
  }
}

export function createCoreSearchProvider(
  service: LatticeService,
  principal: Principal,
): SearchProvider {
  const indexingIsNotOurs = (): Promise<void> => {
    // §6.1's interface includes the index lifecycle because a real provider owns one. This one
    // queries the tree live, so there is nothing to index and nothing to invalidate — which is
    // also why it can never fall behind, and why it will never be as fast as the real thing.
    return Promise.resolve();
  };

  return {
    id: 'nodes-core',
    kinds: new Set(['node' as const]),

    index: indexingIsNotOurs,
    upsert: indexingIsNotOurs,
    delete: indexingIsNotOurs,

    async *query(q: Query, opts: QueryOptions): AsyncIterable<ResultBatch> {
      if (opts.kinds !== undefined && !opts.kinds.has('node')) {
        yield { providerId: 'nodes-core', results: [], exhausted: true, total: 0 };
        return;
      }

      const out: Translation = { clauses: [], unsupported: [] };
      translate(q, false, out);
      if (out.unsupported.length > 0) {
        throw new UnsupportedClauseError([...new Set(out.unsupported)], SUPPORTED);
      }

      const offset = opts.cursor === undefined ? 0 : Number.parseInt(opts.cursor, 10) || 0;
      const result = await service.queryNodes(principal, out.clauses, {
        limit: opts.limit,
        offset,
      });

      const results: SearchResult[] = result.nodes.map((node) => ({
        kind: 'node',
        id: node.id,
        path: node.path,
        title: node.title,
        // Ranking is §6.5 and belongs to the real provider. A fabricated score here would be a
        // relevance claim this provider is in no position to make; results come back in path
        // order and say nothing about which is best.
        score: 0,
        highlights: [],
      }));

      const nextOffset = offset + results.length;
      const exhausted = nextOffset >= result.total;
      yield {
        providerId: 'nodes-core',
        results,
        exhausted,
        total: result.total,
        ...(exhausted ? {} : { nextCursor: String(nextOffset) }),
      };
    },
  };
}
