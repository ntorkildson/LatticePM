import { sql, type SQL } from 'drizzle-orm';
import { node } from '@lattice/db';
import { SLUG_PATTERN, type Node, type StateCategory } from '@lattice/schema';
import { authorize, rowToNode, type OperationContext } from './context.js';
import { ValidationError } from './errors.js';

/**
 * A structured node query.
 *
 * This is NOT a search engine and must not become one. `@lattice/search` owns the query language,
 * the parser, the providers, the ranking, and the message corpus (§6.1). What lives here is the
 * one thing a search provider cannot get anywhere else: a way to ask Postgres for the nodes that
 * satisfy a set of structural constraints, using the indexes the schema already has —
 * `node_path_gist` for path predicates, `node_category` for state, `node_title_trgm` for text.
 *
 * The division of labour, stated so the next person does not blur it:
 *
 *   - Text → AST is the parser's job (`@lattice/search`).
 *   - AST → this filter is an adapter's job, and is where a clause this cannot express must be
 *     declared unsupported rather than silently dropped (§6.1).
 *   - Ranking is the provider's job. Results here come back in path order, which is a stable
 *     order and an honest one; it is not a relevance claim.
 *
 * Everything is AND-ed, and any clause may be negated. Disjunction is deliberately absent: `or`
 * needs a real planner, a real planner is an engine, and the engine is being built next door.
 */

export interface NodeQueryClause {
  /** Case-insensitive literal substring over path, title, and objective (§6.4 default). */
  text?: string;
  /** An ltree `lquery` glob, e.g. `Game.*{1}.UI`. Segments are validated before binding. */
  pathGlob?: string;
  /** Subtree containment: this node and everything beneath it. The `in:` filter. */
  inPath?: string;
  /** A literal workflow state key, e.g. `in_review`. */
  state?: string;
  /** One of the five fixed categories. What `is:open` and friends resolve to. */
  category?: StateCategory;
  kind?: string;
  /** A principal handle. `has:assignee` is `assigned: true` instead. */
  assignee?: string;
  assigned?: boolean;
  /** `facet:k=v`, or `facet:k` for "carries this key at all". Negated rows never match. */
  facet?: { key: string; value?: string };
  hasObjective?: boolean;
  hasChildren?: boolean;
  /** Has at least one incoming `blocks` edge from a node that is not done or dropped. */
  hasBlockers?: boolean;
  /** Inverts whichever predicate the clause carries. */
  negated?: boolean;
}

export interface NodeQueryOptions {
  /** Clamped to 1..500. */
  limit?: number;
  /** Rows to skip, for the cursorless paging an M1 result list needs. */
  offset?: number;
  includeArchived?: boolean;
}

export interface NodeQueryResult {
  nodes: Node[];
  /** Total matches, so a caller can say "showing 20 of 138" without a second query. */
  total: number;
}

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 500;

/**
 * Validate a path glob before it reaches the database.
 *
 * `lquery` is a real grammar and a malformed one raises a syntax error that means nothing to the
 * agent that typed it. Everything is bound as a parameter, so this is not an injection guard —
 * it is the difference between a usable message and `syntax error at or near "{"`.
 */
function assertValidLquery(pattern: string): void {
  const segments = pattern.split('.');
  const ok = segments.every(
    (segment) =>
      segment === '*' ||
      /^\*\{\d+(,\d*)?\}$/.test(segment) ||
      SLUG_PATTERN.test(segment) ||
      /^[A-Za-z0-9_][A-Za-z0-9_-]*\*$/.test(segment),
  );
  if (!ok) {
    throw new ValidationError(
      `'${pattern}' is not a valid path pattern; use segments, '*' for one level, and '**' for any depth (e.g. Game.*.UI or Game.Inventory.**)`,
      { pattern },
    );
  }
}

function assertValidPath(path: string): void {
  const ok = path.split('.').every((segment) => SLUG_PATTERN.test(segment));
  if (!ok) {
    throw new ValidationError(`'${path}' is not a valid node path`, { path });
  }
}

function predicate(clause: NodeQueryClause): SQL {
  if (clause.text !== undefined) {
    const pattern = `%${clause.text}%`;
    return sql`(node.title ILIKE ${pattern} OR node.path::text ILIKE ${pattern} OR coalesce(node.objective, '') ILIKE ${pattern})`;
  }
  if (clause.pathGlob !== undefined) {
    assertValidLquery(clause.pathGlob);
    return sql`node.path ~ ${clause.pathGlob}::lquery`;
  }
  if (clause.inPath !== undefined) {
    assertValidPath(clause.inPath);
    return sql`node.path <@ ${clause.inPath}::ltree`;
  }
  if (clause.state !== undefined) return sql`node.state = ${clause.state}`;
  if (clause.category !== undefined) return sql`node.state_category = ${clause.category}`;
  if (clause.kind !== undefined) return sql`node.kind = ${clause.kind}`;
  if (clause.assignee !== undefined) {
    return sql`EXISTS (SELECT 1 FROM principal p WHERE p.id = node.assignee_id AND lower(p.handle) = lower(${clause.assignee}))`;
  }
  if (clause.assigned !== undefined) {
    return clause.assigned ? sql`node.assignee_id IS NOT NULL` : sql`node.assignee_id IS NULL`;
  }
  if (clause.facet !== undefined) {
    const valueCondition =
      clause.facet.value === undefined ? sql`true` : sql`f.value = ${clause.facet.value}`;
    return sql`EXISTS (
      SELECT 1 FROM node_facet f
       WHERE f.node_id = node.id AND f.key = ${clause.facet.key} AND ${valueCondition}
         AND f.negated = false
    )`;
  }
  if (clause.hasObjective !== undefined) {
    return clause.hasObjective
      ? sql`node.objective IS NOT NULL AND node.objective <> ''`
      : sql`(node.objective IS NULL OR node.objective = '')`;
  }
  if (clause.hasChildren !== undefined) {
    const exists = sql`EXISTS (SELECT 1 FROM node c WHERE c.parent_id = node.id AND c.archived_at IS NULL)`;
    return clause.hasChildren ? exists : sql`NOT ${exists}`;
  }
  if (clause.hasBlockers !== undefined) {
    const exists = sql`EXISTS (
      SELECT 1 FROM edge e JOIN node s ON s.id = e.src_id
       WHERE e.kind = 'blocks' AND e.dst_id = node.id
         AND s.state_category IN ('open', 'active', 'blocked')
    )`;
    return clause.hasBlockers ? exists : sql`NOT ${exists}`;
  }
  throw new ValidationError('a query clause must carry exactly one predicate', {
    clause: Object.keys(clause),
  });
}

export async function queryNodes(
  ctx: OperationContext,
  clauses: readonly NodeQueryClause[],
  options: NodeQueryOptions = {},
): Promise<NodeQueryResult> {
  authorize(ctx, 'read', null);

  const limit = Math.max(1, Math.min(options.limit ?? DEFAULT_LIMIT, MAX_LIMIT));
  const offset = Math.max(0, options.offset ?? 0);

  const conditions: SQL[] = [
    options.includeArchived === true ? sql`true` : sql`node.archived_at IS NULL`,
  ];
  for (const clause of clauses) {
    const expression = predicate(clause);
    conditions.push(clause.negated === true ? sql`NOT (${expression})` : expression);
  }
  const where = sql.join(conditions, sql` AND `);

  const [countRow] = (
    await ctx.exec.execute<{ total: string | number }>(sql`
      SELECT count(*) AS total FROM node WHERE ${where}
    `)
  ).rows;

  // Through the query builder rather than `execute`, so Drizzle's column mappers run: raw rows
  // come back snake_cased with string timestamps, which is the bug `docs/api.md` records.
  const rows = await ctx.exec
    .select()
    .from(node)
    .where(where)
    .orderBy(sql`node.path ASC`)
    .limit(limit)
    .offset(offset);

  return {
    nodes: rows.map(rowToNode),
    total: Number(countRow?.total ?? 0),
  };
}
