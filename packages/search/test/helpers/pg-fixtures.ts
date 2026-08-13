import pg from 'pg';
import { searchTestDatabaseUrl } from './config.js';

/**
 * Fixtures written straight into Postgres.
 *
 * Chat is not built (D3), so there is no service method that posts a message. These tests insert
 * `message` rows directly, which is the honest way to exercise a provider that is a *view* over
 * a table someone else writes: the generated `search_tsv` column and the trigram index have to
 * do their work with no help from this package, and that is exactly what is being verified.
 */

export interface Fixture {
  pool: pg.Pool;
  close(): Promise<void>;
}

export async function connectFixture(): Promise<Fixture> {
  const pool = new pg.Pool({ connectionString: searchTestDatabaseUrl(), max: 4 });
  return { pool, close: () => pool.end() };
}

export async function truncate(pool: pg.Pool): Promise<void> {
  await pool.query(
    'TRUNCATE message, edge, node_facet, facet_value, facet_key, channel, node, principal CASCADE',
  );
}

export async function createPrincipal(pool: pg.Pool, handle: string): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO principal (kind, handle, display_name) VALUES ('human', $1, $1) RETURNING id`,
    [handle],
  );
  return rows[0]!.id;
}

export interface NodeFixture {
  path: string;
  title?: string;
  kind?: string;
  workflow?: string;
  state?: string;
  /**
   * Written to `node_facet` — the authored rows — and never to `facets_resolved`, which is
   * derived by trigger. Writing the resolved column directly is what let a whole milestone pass
   * with a provider projecting an always-empty value and not one test noticing.
   */
  facets?: Record<string, string[]>;
  assignee?: string | null;
  /** `node.pm_id` (0006). Owner and PM are independent columns and both take any principal. */
  pm?: string | null;
  objective?: string | null;
  progress?: number | null;
  archived?: boolean;
}

/**
 * Insert a node, deriving `parent_id` from the path and `state_category` from the workflow.
 *
 * The category is looked up rather than passed, because the three-column foreign key would
 * reject a guess — which is the point of that constraint and worth leaning on in a fixture.
 */
export async function createNode(pool: pg.Pool, fixture: NodeFixture): Promise<string> {
  const segments = fixture.path.split('.');
  const slug = segments[segments.length - 1]!;
  const parentPath = segments.slice(0, -1).join('.');
  const workflow = fixture.workflow ?? 'basic';
  const state = fixture.state ?? 'idea';

  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO node (parent_id, path, slug, title, kind, workflow_id, state, state_category,
                       objective, progress, assignee_id, pm_id, sort_key, archived_at)
     SELECT (SELECT id FROM node WHERE path = $1::ltree),
            $2::ltree, $3, $4, $5,
            w.id, ws.key, ws.category,
            $8, $9, $10, $11, 'm',
            CASE WHEN $12 THEN now() ELSE NULL END
       FROM workflow w
       JOIN workflow_state ws ON ws.workflow_id = w.id AND ws.key = $7
      WHERE w.key = $6
     RETURNING id`,
    [
      parentPath === '' ? null : parentPath,
      fixture.path,
      slug,
      fixture.title ?? slug,
      fixture.kind ?? 'task',
      workflow,
      state,
      fixture.objective ?? null,
      fixture.progress ?? null,
      fixture.assignee ?? null,
      fixture.pm ?? null,
      fixture.archived ?? false,
    ],
  );
  const id = rows[0]?.id;
  if (id === undefined) {
    throw new Error(
      `could not create ${fixture.path}: no state '${state}' in workflow '${workflow}'`,
    );
  }
  // Facets are rows in `node_facet`, which is where a real tag lands. `facets_resolved` — what
  // the provider actually reads — follows from them by trigger (migration 0007), so this fixture
  // exercises the same path production does: assert the row, let the database resolve.
  //
  // Order matters here in a way it did not before: the node is inserted first, so it is born with
  // whatever its parent hands down, and these rows then re-resolve its subtree.
  //
  // The vocabulary is registry-controlled (§8.3) and nothing is seeded by migration, so the key
  // and value have to exist before a node can carry them — `node_facet` has a composite foreign
  // key into `facet_value`. Registering here keeps the fixture a single call.
  for (const [key, values] of Object.entries(fixture.facets ?? {})) {
    await pool.query(`INSERT INTO facet_key (key) VALUES ($1) ON CONFLICT (key) DO NOTHING`, [key]);
    for (const value of values) {
      await pool.query(
        `INSERT INTO facet_value (key, value) VALUES ($1, $2) ON CONFLICT (key, value) DO NOTHING`,
        [key, value],
      );
      await pool.query(`INSERT INTO node_facet (node_id, key, value) VALUES ($1, $2, $3)`, [
        id,
        key,
        value,
      ]);
    }
  }
  await pool.query('INSERT INTO channel (id) VALUES ($1)', [id]);
  return id;
}

export interface MessageFixture {
  channelId: string;
  authorId: string;
  text: string;
  createdAt?: Date;
  messageClass?: 'user' | 'system';
  isDecision?: boolean;
  threadTs?: string | null;
}

/** Body is a block array, per §5.2. `jsonb_block_text` is what flattens it for search. */
export async function postMessage(pool: pg.Pool, fixture: MessageFixture): Promise<string> {
  const body = [{ type: 'text', spans: [{ text: fixture.text }] }];
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO message (channel_id, author_id, class, body, created_at, is_decision, thread_ts)
     VALUES ($1, $2, $3::message_class, $4::jsonb, $5, $6, $7)
     RETURNING id`,
    [
      fixture.channelId,
      fixture.authorId,
      fixture.messageClass ?? 'user',
      JSON.stringify(body),
      fixture.createdAt ?? new Date(),
      fixture.isDecision ?? false,
      fixture.threadTs ?? null,
    ],
  );
  return rows[0]!.id;
}

export async function createBlockedEdge(pool: pg.Pool, src: string, dst: string): Promise<void> {
  await pool.query(`INSERT INTO edge (kind, src_id, dst_id) VALUES ('blocks', $1, $2)`, [src, dst]);
}
