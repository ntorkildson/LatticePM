import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { encodeEvent, encodeNode } from '@lattice/schema';
import { getEventsBySeq, listEvents, maxEventSeq } from '../src/events.js';
import { resolveNodeRef } from '../src/nodes.js';
import { createHarness, type Harness } from './helpers/harness.js';

/**
 * Driver type parsing, and the class of bug it produced once already.
 *
 * Drizzle installs its own type parsers on the node-postgres connection so that its column
 * mappers own the conversion from wire text to JavaScript values. Those mappers only run for
 * columns Drizzle knows about — that is, for `select()` against a table in `schema.ts`. A raw
 * `execute()` bypasses them entirely and hands back whatever Drizzle's parser produced, which
 * for `timestamptz` is a *string*.
 *
 * So a function that reads a timestamp from a raw `execute()` and declares the field `Date` is
 * lying, and TypeScript cannot catch it: the lie only surfaces at the first caller that calls a
 * `Date` method. That caller is `encodeDate` in `@lattice/schema/wire`, on the way out of the
 * HTTP layer — as far from the raw query as it is possible to get.
 *
 * `listEvents` had exactly this bug. These tests are the audit of every other raw-query read
 * path in this package, expressed as assertions rather than as a claim in a commit message:
 *
 *   - the driver's actual behaviour, so a Drizzle upgrade that changes it fails here rather
 *     than in production;
 *   - every `Date` a raw-query-backed read returns is really a `Date`;
 *   - every `bigint` it returns is really a `bigint`;
 *   - and the wire encoders, which are where the lie became a crash, survive the round trip.
 *
 * The other raw `execute()` call sites in this package — `templates.ts`, `registry.ts`,
 * `edges.ts` (`findBlocksPath`), and the alias, sibling-slug, sort-key, rollup, and bulk-update
 * queries in `nodes.ts` — read only text, uuid, boolean, and count columns, and the counts are
 * declared `string | number` and coerced with `Number()`. There is nothing left to fix in them,
 * which the subtree assertion below spot-checks.
 */

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
});
afterAll(async () => {
  await h.close();
});

describe('driver type parsing', () => {
  it('returns timestamps as strings from a raw execute — the reason `toDate` exists', async () => {
    const viaDrizzle = await h.db.execute<{ ts: unknown; big: unknown }>(
      sql`SELECT now() AS ts, 42::bigint AS big`,
    );
    const raw = await h.pool.query<{ ts: unknown; big: unknown }>(
      `SELECT now() AS ts, 42::bigint AS big`,
    );

    // If this ever starts returning a Date, the coercions guarded below become redundant rather
    // than wrong — but somebody should find that out here, on purpose.
    expect(viaDrizzle.rows[0]!.ts).toBeTypeOf('string');
    expect(raw.rows[0]!.ts).toBeInstanceOf(Date);

    // INT8 is the one type `@lattice/db` overrides globally, so both paths agree.
    expect(viaDrizzle.rows[0]!.big).toBeTypeOf('bigint');
    expect(raw.rows[0]!.big).toBeTypeOf('bigint');
  });
});

describe('raw-query reads return what they declare', () => {
  it('listEvents and getEventsBySeq hand back real Dates and real bigints', async () => {
    const created = await h.service.createNode(h.nate, { title: 'Game', kind: 'area' });
    await h.service.setState(h.nate, { node: { id: created.node.id }, state: 'active' });

    const listed = await listEvents(h.db, { limit: 10 });
    expect(listed.length).toBe(2);
    for (const event of listed) {
      expect(event.at).toBeInstanceOf(Date);
      expect(Number.isNaN(event.at.getTime())).toBe(false);
      expect(event.seq).toBeTypeOf('bigint');
    }

    const bySeq = await getEventsBySeq(
      h.db,
      listed.map((event) => event.seq),
    );
    expect(bySeq.map((event) => event.seq)).toEqual(listed.map((event) => event.seq));
    for (const event of bySeq) {
      expect(event.at).toBeInstanceOf(Date);
      expect(event.at.getTime()).toBe(listed.find((e) => e.seq === event.seq)!.at.getTime());
    }
  });

  it('encodes to the wire without throwing — the caller the original bug crashed', async () => {
    const created = await h.service.createNode(h.nate, { title: 'Game', kind: 'area' });

    const [event] = await listEvents(h.db, { limit: 1 });
    const wire = encodeEvent(event!);
    expect(wire.at).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
    expect(wire.seq).toMatch(/^\d+$/);

    // The same encoder over the drizzle-mapped read path, which was never broken, so that the
    // two paths are asserted to agree rather than assumed to.
    const nodeWire = encodeNode(created.node);
    expect(nodeWire.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
  });

  it('maxEventSeq is a bigint on a populated log and null on an empty one', async () => {
    expect(await maxEventSeq(h.db)).toBeNull();
    await h.service.createNode(h.nate, { title: 'Game', kind: 'area' });
    const seq = await maxEventSeq(h.db);
    expect(seq).toBeTypeOf('bigint');
    expect(seq! > 0n).toBe(true);
  });

  it('the remaining raw-query reads return their declared scalars', async () => {
    const root = await h.service.createNode(h.nate, { title: 'Game', kind: 'area' });
    const child = await h.service.createNode(h.nate, {
      parent: { id: root.node.id },
      title: 'Inventory',
      kind: 'feature',
    });
    // Leaves a path_alias behind, so the alias query below has something to resolve.
    await h.service.renameNode(h.nate, { node: { id: child.node.id }, newSlug: 'inventory-v2' });

    // `getSubtree` rollups and child counts come from raw aggregate queries where `count(*)` is
    // an INT8 the driver hands back as a bigint; the code coerces with `Number()`.
    const subtree = await h.service.getSubtree(h.nate, { id: root.node.id }, { depth: 5 });
    expect(subtree.length).toBeGreaterThan(0);
    for (const entry of subtree) {
      expect(entry.childCount).toBeTypeOf('number');
      expect(Number.isInteger(entry.childCount)).toBe(true);
      expect(entry.rollup.total).toBeTypeOf('number');
      expect(Number.isInteger(entry.rollup.total)).toBe(true);
      expect(entry.node.createdAt).toBeInstanceOf(Date);
    }
    expect(subtree[0]!.childCount).toBe(1);

    // The alias lookup is a raw query returning two ltree columns cast to text.
    const viaAlias = await resolveNodeRef(h.db, { path: 'Game.Inventory' });
    expect(viaAlias.viaAlias).toBe(true);
    expect(viaAlias.node.path).toBe('Game.inventory-v2');
    expect(viaAlias.node.updatedAt).toBeInstanceOf(Date);

    const roots = await h.service.listRoots(h.nate);
    expect(roots).toHaveLength(1);
    expect(roots[0]!.createdAt).toBeInstanceOf(Date);
  });
});
