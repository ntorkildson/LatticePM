import { and as andQuery, type Query } from '../ast.js';
import { compileGlob } from '../glob.js';

/**
 * Pushing the AST into SQL.
 *
 * The planner splits a query into the part Postgres can answer and the part it cannot, and it is
 * careful about the difference. Push what is expressible; evaluate the rest in JavaScript over
 * the rows that came back; never approximate.
 *
 * The splitting rules, which are the only subtle thing here:
 *
 *  - **AND** pushes the branches it can and keeps the rest as a residual. Narrowing in SQL and
 *    filtering the remainder in JS is always correct for a conjunction.
 *  - **OR** pushes only if *every* branch pushes. Half an OR is not a filter, it is a wrong
 *    answer, so a single unpushable branch sends the whole disjunction to the residual.
 *  - **NOT** pushes only if its subject pushes completely, for the same reason.
 *
 * `regex` is the clause that never pushes. Postgres regular expressions are POSIX and the
 * language here is JavaScript's, including lookarounds and backreferences; translating between
 * them is a source of silent wrongness, so the provider fetches candidates and runs the real
 * `RegExp` itself (§6.1).
 */

/**
 * A node's facets: `node.facets_resolved`, read straight off the row.
 *
 * This used to be a `LEFT JOIN LATERAL` that aggregated `node_facet` per candidate row, with a
 * comment explaining that it was standing in for `facets_resolved` until inheritance existed —
 * the column was `{}` on every row, so reading it made `facet:discipline=art`, the design's own
 * example query, match nothing. Migration 0007 made the column real and trigger-maintained, so
 * the stand-in is gone and there is no join here at all.
 *
 * Three things got better at once, which is why this is the shape the planner wanted all along:
 *
 *  - **The answer is now the right one.** `facet:` matches a node that inherits the value from an
 *    ancestor, which is what a facet has always meant in the design and what the client-side
 *    matcher — reading the same resolved set through the node corpus — now also answers. One
 *    filter, one meaning, whichever surface asked.
 *  - **The push-down is cheaper.** A per-row lateral aggregate becomes a column reference, and
 *    `node_facets_gin` (jsonb_ops) can serve `@>` and `?` directly instead of the planner having
 *    to materialise a jsonb object per candidate before testing it.
 *  - **Negation is total without any help.** See below.
 */

/**
 * The expression every facet clause reads.
 *
 * The `coalesce` survives the rewrite even though `facets_resolved` is `NOT NULL DEFAULT '{}'`
 * and the message query reaches `node` by an inner join, so no NULL can arrive here today. It
 * stays because of what it protects: `NOT (NULL @> …)` is `NULL`, not `TRUE`, and that would
 * quietly drop untagged nodes from `-facet:system=ui` rather than matching them. Negation being
 * total is the property this planner exists to preserve, and it should not become a fact about
 * how the `node` row happened to get into the query.
 */
export const FACETS_COLUMN = `coalesce(n.facets_resolved, '{}'::jsonb)`;

export class Params {
  readonly values: unknown[] = [];

  add(value: unknown): string {
    this.values.push(value);
    return `$${this.values.length}`;
  }
}

export interface Plan {
  /** A SQL boolean expression, or null when nothing could be pushed. */
  readonly sql: string | null;
  /** The clauses that must be re-checked in JavaScript, or null when none. */
  readonly residual: Query | null;
}

export type TextMode = 'substring' | 'fts';

/**
 * What the rows coming back are.
 *
 * One planner, two corpora. `message` is the original caller — `PgMessageProvider` joins
 * `message m` to its channel's `node n` — and `node` is what a lens evaluates over, where there
 * is no `m` in scope at all. Making this explicit rather than sniffing at `textColumn` is what
 * stops the two from quietly sharing a wrong answer: `date:` means the message's `created_at` on
 * one and the node's `updated_at` on the other, and `is:system` is a message class that no node
 * can ever have.
 *
 * The clauses that differ are exactly the ones that name a column only one of the two has. Every
 * clause that reads `n.` — path, title, facets, state, kind, assignee, pm — is identical for
 * both, which is the reason a second planner would have been a bug rather than a duplication.
 */
export type PlanTarget = 'message' | 'node';

export interface PlanContext {
  readonly params: Params;
  /**
   * Which corpus the plan is being built for. See `PlanTarget`.
   *
   * Optional, defaulting to `message`, so the shape a caller wrote before lenses existed still
   * means what it meant. A node planner has to say so.
   */
  readonly target?: PlanTarget;
  /**
   * How a bare term is matched.
   *
   * `substring` is the language's default semantics — literal, case-insensitive, not
   * word-tokenised — served by `message_trgm_idx` (`pg_trgm`) through `ILIKE '%…%'`.
   *
   * `fts` is stemmed word search through `message_tsv_idx` (`search_tsv @@ websearch_to_tsquery`).
   * It is a *different* language, not an optimisation of the first: `inven` finds `Inventory`
   * under `substring` and finds nothing under `fts`, while `running` finds `run` under `fts` and
   * nothing under `substring`. The two are exposed as a deliberate choice rather than silently
   * blended, because AND-ing them would drop rows that literally contain the typed text whenever
   * the stemmer disagreed.
   */
  readonly textMode: TextMode;
  /** Column expression holding the message's flattened text. */
  readonly textColumn: string;
}

const NOTHING: Plan = { sql: null, residual: null };

/**
 * A clause that is meaningful in the language but unsatisfiable for this corpus.
 *
 * `is:system` over nodes, `has:thread` over nodes: the clause parsed, it is well-formed, and no
 * node will ever match it. That is a `FALSE` predicate and NOT an unsupported clause — the
 * difference matters, because "I could not evaluate this" makes a UI warn and "nothing matches
 * this" is simply the answer.
 */
const NEVER: Plan = { sql: 'FALSE', residual: null };

export function planQuery(query: Query, ctx: PlanContext): Plan {
  switch (query.op) {
    case 'all':
      return { sql: 'TRUE', residual: null };

    case 'and': {
      const parts: string[] = [];
      const residuals: Query[] = [];
      for (const term of query.terms) {
        const plan = planQuery(term, ctx);
        if (plan.sql !== null) parts.push(plan.sql);
        if (plan.residual !== null) residuals.push(plan.residual);
      }
      return {
        sql: parts.length === 0 ? null : `(${parts.join(' AND ')})`,
        residual: residuals.length === 0 ? null : andQuery(residuals),
      };
    }

    case 'or': {
      const parts: string[] = [];
      for (const term of query.terms) {
        const plan = planQuery(term, ctx);
        if (plan.sql === null || plan.residual !== null) {
          // One unpushable branch poisons the whole disjunction.
          return { sql: null, residual: query };
        }
        parts.push(plan.sql);
      }
      return { sql: `(${parts.join(' OR ')})`, residual: null };
    }

    case 'not': {
      const inner = planQuery(query.term, ctx);
      if (inner.sql === null || inner.residual !== null) return { sql: null, residual: query };
      return { sql: `(NOT ${inner.sql})`, residual: null };
    }

    case 'substr':
    case 'phrase': {
      const value = query.value;
      if (ctx.textMode === 'fts') {
        return {
          sql: `(m.search_tsv @@ websearch_to_tsquery('english', ${ctx.params.add(value)}))`,
          residual: null,
        };
      }
      const pattern = ctx.params.add(`%${escapeLike(value)}%`);
      if (ctx.target === 'node') {
        // The same ladder the client-side matcher walks (`local/match.ts`): path, title,
        // objective, body. Membership only — the ordering that makes an exact segment beat a
        // substring is the ranker's job and is not expressible as a WHERE clause.
        return {
          sql:
            `(n.path::text ILIKE ${pattern} OR n.title ILIKE ${pattern} ` +
            `OR coalesce(n.objective, '') ILIKE ${pattern} OR ${ctx.textColumn} ILIKE ${pattern})`,
          residual: null,
        };
      }
      // Also matched against the channel's path and title: the corpus is messages, but "in the
      // Inventory channel" is part of what someone means when they type `inven`.
      return {
        sql: `(${ctx.textColumn} ILIKE ${pattern} OR n.path::text ILIKE ${pattern} OR n.title ILIKE ${pattern})`,
        residual: null,
      };
    }

    case 'regex':
      return { sql: null, residual: query };

    case 'glob': {
      const { source } = compileGlob(query.pattern);
      return { sql: `(n.path::text ~* ${ctx.params.add(source)})`, residual: null };
    }

    case 'field':
      return planField(query, ctx);
  }
}

function planField(query: Extract<Query, { op: 'field' }>, ctx: PlanContext): Plan {
  const p = ctx.params;

  switch (query.field) {
    case 'path':
      if (query.cmp === 'under') {
        return { sql: `(n.path <@ ${p.add(query.value)}::ltree)`, residual: null };
      }
      return {
        sql: `(n.path::text ILIKE ${p.add(`%${escapeLike(query.value)}%`)})`,
        residual: null,
      };

    case 'title':
      return { sql: `(n.title ILIKE ${p.add(`%${escapeLike(query.value)}%`)})`, residual: null };

    case 'objective':
      return {
        sql: `(n.objective ILIKE ${p.add(`%${escapeLike(query.value)}%`)})`,
        residual: null,
      };

    case 'body':
      return {
        sql: `(${ctx.textColumn} ILIKE ${p.add(`%${escapeLike(query.value)}%`)})`,
        residual: null,
      };

    case 'facet':
      if (query.cmp === 'exists') {
        return { sql: `(${FACETS_COLUMN} ? ${p.add(query.key ?? '')})`, residual: null };
      }
      return {
        sql: `(${FACETS_COLUMN} @> ${p.add(JSON.stringify({ [query.key ?? '']: [query.value] }))}::jsonb)`,
        residual: null,
      };

    case 'state':
      return { sql: `(n.state = ${p.add(query.value)})`, residual: null };

    case 'stateCategory':
      return { sql: `(n.state_category = ${p.add(query.value)})`, residual: null };

    case 'kind':
      return { sql: `(lower(n.kind) = ${p.add(query.value.toLowerCase())})`, residual: null };

    case 'author':
      return {
        sql: `(lower(author.handle) = ${p.add(query.value.toLowerCase())})`,
        residual: null,
      };

    case 'assignee':
      return {
        sql: `(lower(assignee.handle) = ${p.add(query.value.toLowerCase())})`,
        residual: null,
      };

    case 'pm':
      return {
        sql: `(lower(pm.handle) = ${p.add(query.value.toLowerCase())})`,
        residual: null,
      };

    case 'class':
      // A node is neither a user message nor a system message.
      if (ctx.target === 'node') return NEVER;
      return { sql: `(m.class = ${p.add(query.value)}::message_class)`, residual: null };

    case 'date': {
      // "Last activity" is the message's own timestamp for a message and the node's `updated_at`
      // for a node — the same question, asked of the row in front of you.
      const column = ctx.target === 'node' ? 'n.updated_at' : 'm.created_at';
      return {
        sql:
          query.cmp === 'before'
            ? `(${column} < ${p.add(query.value)}::timestamptz)`
            : `(${column} >= ${p.add(query.value)}::timestamptz)`,
        residual: null,
      };
    }

    case 'lens':
      // Never pushes, and never post-filters either: this term names a lens whose query has to be
      // read out of the database and spliced in, which happens above every provider (see the
      // `lens` entry in `FieldName`). A term that reached the planner unexpanded is one the
      // caller did not expand, and the honest answer is "I could not evaluate this" rather than a
      // predicate invented from a path.
      return { sql: null, residual: query };

    case 'has':
      return planHas(query.value, ctx);
  }
}

function planHas(target: string, ctx: PlanContext): Plan {
  switch (target) {
    case 'assignee':
      return { sql: '(n.assignee_id IS NOT NULL)', residual: null };
    case 'pm':
      return { sql: '(n.pm_id IS NOT NULL)', residual: null };
    case 'objective':
      return { sql: "(n.objective IS NOT NULL AND n.objective <> '')", residual: null };
    case 'body':
      return { sql: `(${ctx.textColumn} <> '')`, residual: null };
    case 'children':
      return {
        sql: '(EXISTS (SELECT 1 FROM node child WHERE child.parent_id = n.id))',
        residual: null,
      };
    case 'decision':
      // A node does not have a decision; its channel does, and that is a different corpus.
      return ctx.target === 'node' ? NEVER : { sql: '(m.is_decision)', residual: null };
    case 'thread':
      return ctx.target === 'node' ? NEVER : { sql: '(m.thread_ts IS NOT NULL)', residual: null };
    case 'progress':
      return { sql: '(n.progress IS NOT NULL)', residual: null };
    case 'facet':
      return { sql: `(${FACETS_COLUMN} <> '{}'::jsonb)`, residual: null };
    case 'archived':
      return { sql: '(n.archived_at IS NOT NULL)', residual: null };
    case 'blocker':
      // The server has the edge table, so this one is answerable here and not on the client.
      return {
        sql: "(EXISTS (SELECT 1 FROM edge e WHERE e.kind = 'blocks' AND e.dst_id = n.id))",
        residual: null,
      };
    default:
      return NOTHING;
  }
}

/** `%` and `_` are LIKE wildcards and `\` is the default escape character. */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}
