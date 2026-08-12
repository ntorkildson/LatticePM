import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool, loadMigrations, migrate } from '@lattice/db';
import { createHarness, type Harness } from './helpers/harness.js';
import { testDatabaseUrl } from './helpers/config.js';

/**
 * Assertions about the physical schema.
 *
 * The Drizzle definitions in `packages/db/src/schema.ts` are the typed query layer; the SQL
 * migrations are the authority. These tests check the things the doc specified by name — the
 * ltree column and its GIST index, the GIN indexes, the extensions — because an index that was
 * meant to exist and does not is invisible until the tree is large enough to hurt.
 */

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.close();
});

async function indexDefinition(name: string): Promise<string | undefined> {
  const result = await h.db.execute<{ indexdef: string }>(
    sql`SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = ${name}`,
  );
  return result.rows[0]?.indexdef;
}

describe('migrations', () => {
  it('are already applied and re-running them is a no-op', async () => {
    // The suite's global setup drops and recreates the database, so reaching this point at all
    // proves migrations apply cleanly from empty. This proves they are also idempotent.
    const pool = createPool({ connectionString: testDatabaseUrl() });
    try {
      const files = await loadMigrations();
      // The first two are this workstream's and their order is load-bearing: the registry seed
      // needs the tables. Later migrations are other workstreams' and are asserted as applied
      // rather than enumerated, so adding one does not fail an unrelated suite.
      expect(files.map((f) => f.name).slice(0, 2)).toEqual([
        '0001_init.sql',
        '0002_core_registry.sql',
      ]);

      const result = await migrate(pool);
      expect(result.applied).toEqual([]);
      expect(result.alreadyApplied).toEqual(files.map((f) => f.name));
    } finally {
      await pool.end();
    }
  });

  it('refuses to run a migration whose contents changed after it was applied', async () => {
    const pool = createPool({ connectionString: testDatabaseUrl() });
    try {
      await expect(
        migrate(pool, { dir: new URL('./fixtures/tampered', import.meta.url).pathname }),
      ).rejects.toThrow(/already been applied but its contents changed/);
    } finally {
      await pool.end();
    }
  });
});

describe('extensions', () => {
  it('installs ltree and pg_trgm', async () => {
    const result = await h.db.execute<{ extname: string }>(
      sql`SELECT extname FROM pg_extension WHERE extname IN ('ltree', 'pg_trgm') ORDER BY extname`,
    );
    expect(result.rows.map((r) => r.extname)).toEqual(['ltree', 'pg_trgm']);
  });
});

describe('node.path', () => {
  it('is a real ltree column, not text', async () => {
    const result = await h.db.execute<{ udt_name: string }>(sql`
      SELECT udt_name FROM information_schema.columns
       WHERE table_name = 'node' AND column_name = 'path'
    `);
    expect(result.rows[0]!.udt_name).toBe('ltree');
  });

  it('has a GIST index, which is what makes subtree reads cheap', async () => {
    const definition = await indexDefinition('node_path_gist');
    expect(definition).toMatch(/USING gist/);
    expect(definition).toMatch(/\(path\)/);
  });

  it('answers ancestor and descendant queries with the ltree operators', async () => {
    const result = await h.db.execute<{ answer: boolean }>(
      sql`SELECT 'A.B.C'::ltree <@ 'A.B'::ltree AS answer`,
    );
    expect(result.rows[0]!.answer).toBe(true);
  });
});

describe('indexes the doc calls for by name', () => {
  it('has a GIN index on facets_resolved for containment queries', async () => {
    const definition = await indexDefinition('node_facets_gin');
    expect(definition).toMatch(/USING gin/);
    expect(definition).toMatch(/facets_resolved/);
  });

  it('has a trigram GIN index on node titles', async () => {
    const definition = await indexDefinition('node_title_trgm');
    expect(definition).toMatch(/USING gin/);
    expect(definition).toMatch(/gin_trgm_ops/);
  });

  it('has a GIST index on path_alias.old_path for prefix resolution', async () => {
    expect(await indexDefinition('path_alias_gist')).toMatch(/USING gist/);
  });

  it('has a GIN index on the message search vector', async () => {
    const definition = await indexDefinition('message_tsv_idx');
    expect(definition).toMatch(/USING gin/);
    expect(definition).toMatch(/search_tsv/);
  });

  it('has the sibling ordering, event, and edge indexes', async () => {
    for (const name of ['node_sibling_ord', 'event_node', 'edge_src', 'edge_dst']) {
      expect(await indexDefinition(name), name).toBeDefined();
    }
  });

  it('indexes both the literal state and its category for live nodes', async () => {
    expect(await indexDefinition('node_open')).toMatch(/archived_at IS NULL/);
    expect(await indexDefinition('node_category')).toMatch(/state_category/);
  });
});

describe('message table (D3 — shape only)', () => {
  it('exists with a generated tsvector column', async () => {
    const result = await h.db.execute<{ is_generated: string }>(sql`
      SELECT is_generated FROM information_schema.columns
       WHERE table_name = 'message' AND column_name = 'search_tsv'
    `);
    expect(result.rows[0]!.is_generated).toBe('ALWAYS');
  });

  it('flattens a block array to searchable text', async () => {
    const result = await h.db.execute<{ text: string }>(sql`
      SELECT jsonb_block_text(
        '[{"type":"text","spans":[{"text":"ring buffer"}]},{"type":"code","src":"x=1"}]'::jsonb
      ) AS text
    `);
    expect(result.rows[0]!.text).toContain('ring buffer');
    expect(result.rows[0]!.text).toContain('x=1');
  });
});

describe('channel', () => {
  // `digest_descendants` arrived with 0005. The invariant this test guards is unchanged and is
  // the reason the full column list is pinned rather than sampled: `channel` may grow settings,
  // and it may never grow an identifier. A `channel_id` or a `node_id` column here would mean
  // channel.id had stopped being node.id, and every "the channel is the node" assumption in the
  // codebase would be quietly wrong.
  it('has no identifier of its own — its primary key is the node id', async () => {
    const result = await h.db.execute<{ column_name: string }>(sql`
      SELECT column_name FROM information_schema.columns
       WHERE table_name = 'channel' ORDER BY ordinal_position
    `);
    expect(result.rows.map((r) => r.column_name)).toEqual([
      'id',
      'created_at',
      'digest_descendants',
    ]);
  });
});

describe('no taxonomy is seeded (D1)', () => {
  it('creates no nodes and no facet vocabulary by migration', async () => {
    await h.reset();
    // count(*) is INT8, and the client registers a parser that returns BigInt so that event.seq
    // cursors never round — see the note in packages/db/src/client.ts.
    const counts = await h.db.execute<{
      nodes: bigint;
      facet_keys: bigint;
      facet_values: bigint;
    }>(sql`
      SELECT (SELECT count(*) FROM node) AS nodes,
             (SELECT count(*) FROM facet_key) AS facet_keys,
             (SELECT count(*) FROM facet_value) AS facet_values
    `);
    expect(counts.rows[0]).toEqual({ nodes: 0n, facet_keys: 0n, facet_values: 0n });
  });

  it('seeds only the registry a createNode call needs to resolve', async () => {
    await h.reset();
    const workflows = await h.db.execute<{ key: string }>(
      sql`SELECT key FROM workflow ORDER BY key`,
    );
    expect(workflows.rows.map((r) => r.key)).toEqual([
      'art-asset',
      'basic',
      'design',
      'engineering',
    ]);

    const kinds = await h.db.execute<{ key: string }>(sql`SELECT key FROM node_kind ORDER BY key`);
    expect(kinds.rows.map((r) => r.key)).toEqual(['area', 'bug', 'doc', 'feature', 'lens', 'task']);
  });
});
