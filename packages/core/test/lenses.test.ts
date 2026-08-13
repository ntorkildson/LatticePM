import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Caller } from '../src/context.js';
import { CycleError, ValidationError } from '../src/errors.js';
import { createLens } from '../src/lenses.js';
import { createHarness, registerFacet, type Harness } from './helpers/harness.js';

/**
 * Lenses: a saved query that IS a node.
 *
 * The suite is organised around the four claims the feature makes and nothing else:
 *
 *   1. Creating one is ONE transaction over a node, a channel, and a `lens` row.
 *   2. Evaluating one counts by `state_category` across disciplines, over the whole match set.
 *   3. `lens:` resolves at evaluation and a cycle is a named error rather than a hang.
 *   4. A lens is a node, so everything true of nodes — facet inheritance, archiving, permission —
 *      is true of it without this feature re-implementing any of it.
 *
 * Real Postgres throughout. Two of the assertions below (the keyset boundary, and the trigger
 * that gives a lens its inherited facets) are properties of the database rather than of this
 * code, and a fake at that seam would test the fake.
 */

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  await registerFacet(h.db, 'discipline', ['art', 'eng', 'audio']);
  await registerFacet(h.db, 'system', ['ui', 'net']);
});
afterAll(async () => {
  await h.close();
});

/**
 * A tree that spans disciplines, which is the only kind of tree a lens is interesting over.
 *
 * `bug` runs the engineering workflow, `doc` the design one, and `task` the basic one. Their
 * "in progress" states are spelled `in_review`, `drafting`, and `active`, and all three roll up
 * to the `active` category — which is the whole reason rollups are by category.
 */
interface Seeded {
  game: string;
  inventory: string;
  combat: string;
  iconSet: string;
  gridLayout: string;
  hud: string;
  stale: string;
}

async function seedTree(): Promise<Seeded> {
  const game = await h.service.createNode(h.nate, { title: 'Game', slug: 'Game', kind: 'area' });
  const inventory = await h.service.createNode(h.nate, {
    parent: { id: game.node.id },
    title: 'Inventory',
    slug: 'Inventory',
    kind: 'feature',
  });
  const combat = await h.service.createNode(h.nate, {
    parent: { id: game.node.id },
    title: 'Combat',
    slug: 'Combat',
    kind: 'feature',
  });

  const iconSet = await h.service.createNode(h.nate, {
    parent: { id: inventory.node.id },
    title: 'Icon set',
    slug: 'IconSet',
    kind: 'task',
    state: 'active',
  });
  const gridLayout = await h.service.createNode(h.nate, {
    parent: { id: inventory.node.id },
    title: 'Grid layout',
    slug: 'GridLayout',
    kind: 'bug',
    state: 'in_review',
  });
  const hud = await h.service.createNode(h.nate, {
    parent: { id: combat.node.id },
    title: 'HUD',
    slug: 'HUD',
    kind: 'doc',
    state: 'drafting',
  });
  const stale = await h.service.createNode(h.nate, {
    parent: { id: combat.node.id },
    title: 'Old HUD',
    slug: 'OldHUD',
    kind: 'task',
    state: 'blocked',
  });

  for (const id of [iconSet.node.id, gridLayout.node.id, hud.node.id, stale.node.id]) {
    await h.service.setFacet(h.nate, { node: { id }, key: 'system', value: 'ui' });
  }

  return {
    game: game.node.id,
    inventory: inventory.node.id,
    combat: combat.node.id,
    iconSet: iconSet.node.id,
    gridLayout: gridLayout.node.id,
    hud: hud.node.id,
    stale: stale.node.id,
  };
}

async function countRows(table: string, where: string): Promise<number> {
  const result = await h.db.execute<{ count: string }>(
    sql.raw(`SELECT count(*)::text AS count FROM ${table} WHERE ${where}`),
  );
  return Number(result.rows[0]?.count ?? '0');
}

describe('createLens', () => {
  it('creates the node, its channel, and the lens row in one transaction', async () => {
    const created = await h.service.createLens(h.nate, {
      title: 'UI',
      slug: 'UI',
      query: 'facet:system=ui -state:dropped',
      groupBy: 'path:2',
      pinned: true,
    });

    expect(created.lens.node.kind).toBe('lens');
    expect(created.lens.node.path).toBe('UI');
    expect(created.channelId).toBe(created.lens.node.id);
    expect(created.lens.groupBy).toEqual({ kind: 'path', depth: 2 });
    expect(created.lens.pinned).toBe(true);

    // The channel is not optional and is not created later.
    expect(await countRows('channel', `id = '${created.lens.node.id}'`)).toBe(1);
    // And the compiled AST is stored beside the source, not left at the column default.
    const [row] = (
      await h.db.execute<{ compiled: unknown }>(
        sql`SELECT compiled FROM lens WHERE id = ${created.lens.node.id}::uuid`,
      )
    ).rows;
    expect(row?.compiled).toMatchObject({ op: 'and' });
  });

  it('emits lens.created beside node.created, carrying the query', async () => {
    const created = await h.service.createLens(h.nate, { title: 'UI', query: 'is:blocked' });
    const events = await h.service.listEvents(h.nate, { nodeId: created.lens.node.id });
    const kinds = events.map((event) => event.kind);
    expect(kinds).toContain('node.created');
    expect(kinds).toContain('lens.created');
    expect(events.at(-1)!.payload).toMatchObject({ query: 'is:blocked', pinned: false });
  });

  it('ROLLS BACK BOTH HALVES. A failure after the insert leaves no node and no channel', async () => {
    await expect(
      h.service.transaction(h.nate, async (ctx) => {
        await createLens(ctx, { title: 'Doomed', slug: 'Doomed', query: 'is:open' });
        // Anything at all, after the node, the channel, and the lens row exist in the
        // transaction. The point is that "the lens row failed" and "the node survived" is not a
        // reachable state, so there is no repair pass to forget to write.
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    expect(await countRows('node', `slug = 'Doomed'`)).toBe(0);
    expect(await countRows('lens', 'true')).toBe(0);
    expect(await countRows('channel', 'true')).toBe(0);
  });

  it('refuses a query that does not parse, with the offending range', async () => {
    const failure = await h.service
      .createLens(h.nate, { title: 'Broken', query: 'facet:' })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ValidationError);
    expect((failure as ValidationError).details.errors).toMatchObject([
      { code: 'empty-field-value', start: 0 },
    ]);
    // Nothing was written. A validation error is not a rolled-back node.
    expect(await countRows('node', `slug = 'broken'`)).toBe(0);
  });

  it('refuses a group_by that is not one of the three forms', async () => {
    await expect(
      h.service.createLens(h.nate, { title: 'Bad', query: 'is:open', groupBy: 'path:0' }),
    ).rejects.toThrow();
    await expect(
      h.service.createLens(h.nate, { title: 'Bad', query: 'is:open', groupBy: 'assignee' }),
    ).rejects.toThrow();
  });
});

describe('updateLens', () => {
  it('recompiles on a query change and leaves source and AST in step', async () => {
    const created = await h.service.createLens(h.nate, { title: 'UI', query: 'is:open' });
    const updated = await h.service.updateLens(
      h.nate,
      { id: created.lens.node.id },
      { query: 'facet:system=ui', groupBy: 'state' },
    );

    expect(updated.lens.query).toBe('facet:system=ui');
    expect(updated.lens.groupBy).toEqual({ kind: 'state' });

    const [row] = (
      await h.db.execute<{ compiled: { op: string; field?: string } }>(
        sql`SELECT compiled FROM lens WHERE id = ${created.lens.node.id}::uuid`,
      )
    ).rows;
    expect(row?.compiled).toMatchObject({ op: 'field', field: 'facet', value: 'ui' });
  });

  it('clears the grouping with an explicit null and leaves it alone when omitted', async () => {
    const created = await h.service.createLens(h.nate, {
      title: 'UI',
      query: 'is:open',
      groupBy: 'state',
    });

    const kept = await h.service.updateLens(h.nate, { id: created.lens.node.id }, { pinned: true });
    expect(kept.lens.groupBy).toEqual({ kind: 'state' });

    const cleared = await h.service.updateLens(
      h.nate,
      { id: created.lens.node.id },
      { groupBy: null },
    );
    expect(cleared.lens.groupBy).toBeNull();
  });

  it('is not gated for an agent — changing a view changes no work', async () => {
    const created = await h.service.createLens(h.nate, { title: 'UI', query: 'is:open' });
    const updated = await h.service.updateLens(
      h.agent,
      { id: created.lens.node.id },
      { query: 'is:live' },
    );
    expect(updated.lens.query).toBe('is:live');
  });
});

describe('archiveLens', () => {
  it('goes through archiveNode, so an agent gets a proposal', async () => {
    const created = await h.service.createLens(h.nate, { title: 'UI', query: 'is:open' });

    await expect(
      h.service.archiveLens(h.agent, { id: created.lens.node.id }),
    ).rejects.toMatchObject({ code: 'proposal_required' });

    const archived = await h.service.archiveLens(h.nate, { id: created.lens.node.id });
    expect(archived.node.archivedAt).not.toBeNull();
    // Archiving is not deletion: the query survives, ready for an unarchive.
    expect(await countRows('lens', `id = '${created.lens.node.id}'`)).toBe(1);
  });
});

describe('listLenses', () => {
  it('lists in path order, filters to pinned, and hides archived by default', async () => {
    await h.service.createLens(h.nate, { title: 'Zed', slug: 'Zed', query: 'is:open' });
    await h.service.createLens(h.nate, {
      title: 'Alpha',
      slug: 'Alpha',
      query: 'is:open',
      pinned: true,
    });
    const gone = await h.service.createLens(h.nate, {
      title: 'Gone',
      slug: 'Gone',
      query: 'is:open',
    });
    await h.service.archiveLens(h.nate, { id: gone.lens.node.id });

    expect((await h.service.listLenses(h.nate)).map((l) => l.node.path)).toEqual(['Alpha', 'Zed']);
    expect(
      (await h.service.listLenses(h.nate, { pinnedOnly: true })).map((l) => l.node.path),
    ).toEqual(['Alpha']);
    expect(
      (await h.service.listLenses(h.nate, { includeArchived: true })).map((l) => l.node.path),
    ).toEqual(['Alpha', 'Gone', 'Zed']);
  });
});

describe('evaluateLens', () => {
  it('matches across disciplines and rolls up by CATEGORY, never by state', async () => {
    await seedTree();
    const lens = await h.service.createLens(h.nate, {
      title: 'UI',
      query: 'facet:system=ui',
    });

    const result = await h.service.evaluateLens(h.nate, { lens: { id: lens.lens.node.id } });

    // Three different literal states — `active`, `in_review`, `drafting` — from three different
    // workflows, all of them the `active` category. Plus one `blocked`.
    expect(new Set(result.rows.map((row) => row.node.state))).toEqual(
      new Set(['active', 'in_review', 'drafting', 'blocked']),
    );
    expect(result.rollup).toEqual({
      open: 0,
      active: 3,
      blocked: 1,
      done: 0,
      dropped: 0,
      total: 4,
    });
    expect(result.unsupported).toEqual([]);
    expect(result.groups).toBeNull();
  });

  it('EXCLUDES LENSES by default and includes them when the query asks', async () => {
    await seedTree();
    // A lens that would match itself: it lives under Game and carries no facet, but `is:live`
    // is true of every freshly created node, lenses included.
    const lens = await h.service.createLens(h.nate, { title: 'Live', query: 'is:live' });

    const excluded = await h.service.evaluateLens(h.nate, { lens: { id: lens.lens.node.id } });
    expect(excluded.rows.some((row) => row.node.kind === 'lens')).toBe(false);
    expect(excluded.query).toContain('-kind:lens');

    const asked = await h.service.createLens(h.nate, {
      title: 'Lenses',
      query: 'kind:lens',
    });
    const included = await h.service.evaluateLens(h.nate, { lens: { id: asked.lens.node.id } });
    expect(included.rows.every((row) => row.node.kind === 'lens')).toBe(true);
    expect(included.rows.length).toBeGreaterThan(0);
    expect(included.query).not.toContain('-kind:lens');
  });

  it('groups by state, rolling each group up by category', async () => {
    await seedTree();
    const lens = await h.service.createLens(h.nate, {
      title: 'UI',
      query: 'facet:system=ui',
      groupBy: 'state',
    });

    const result = await h.service.evaluateLens(h.nate, { lens: { id: lens.lens.node.id } });
    const byKey = new Map(result.groups!.map((group) => [group.key, group]));

    expect([...byKey.keys()].sort()).toEqual(['active', 'blocked', 'drafting', 'in_review']);
    expect(byKey.get('in_review')!.rollup.active).toBe(1);
    expect(byKey.get('blocked')!.rollup.blocked).toBe(1);
    // Every row names its group, so a client can bucket the page it holds.
    for (const row of result.rows) expect(row.groups).toEqual([row.node.state]);
  });

  it('groups by a facet key, reading the resolved set so inherited values group too', async () => {
    const ids = await seedTree();
    // Authored on the feature, inherited by both its children (migration 0007).
    await h.service.setFacet(h.nate, {
      node: { id: ids.inventory },
      key: 'discipline',
      value: 'art',
    });
    await h.service.setFacet(h.nate, { node: { id: ids.hud }, key: 'discipline', value: 'audio' });

    const lens = await h.service.createLens(h.nate, {
      title: 'UI by discipline',
      query: 'facet:system=ui',
      groupBy: 'facet:discipline',
    });
    const result = await h.service.evaluateLens(h.nate, { lens: { id: lens.lens.node.id } });
    const byKey = new Map(result.groups!.map((group) => [group.key, group.rollup.total]));

    // IconSet and GridLayout inherit `art` from Inventory without being tagged themselves.
    expect(byKey.get('art')).toBe(2);
    expect(byKey.get('audio')).toBe(1);
    // The node with no value for the key is a group, not an omission.
    expect(byKey.get('')).toBe(1);
    expect(result.groups!.find((group) => group.key === '')!.label).toBe('(none)');
  });

  it('puts a multi-valued facet in every group it belongs to', async () => {
    const ids = await seedTree();
    await h.service.setFacet(h.nate, {
      node: { id: ids.iconSet },
      key: 'discipline',
      value: 'art',
    });
    await h.service.setFacet(h.nate, {
      node: { id: ids.iconSet },
      key: 'discipline',
      value: 'eng',
    });

    const result = await h.service.evaluateLens(
      h.nate,
      { query: 'facet:system=ui', groupBy: { kind: 'facet', key: 'discipline' } },
      {},
    );

    const row = result.rows.find((entry) => entry.node.id === ids.iconSet)!;
    expect([...row.groups].sort()).toEqual(['art', 'eng']);
    // Four rows, five group memberships. The counts are memberships, and they are meant to be.
    const memberships = result.groups!.reduce((sum, group) => sum + group.rollup.total, 0);
    expect(result.rollup.total).toBe(4);
    expect(memberships).toBe(5);
  });

  it('groups by the first n path segments', async () => {
    await seedTree();
    const result = await h.service.evaluateLens(
      h.nate,
      { query: 'facet:system=ui', groupBy: { kind: 'path', depth: 2 } },
      {},
    );

    const byKey = new Map(result.groups!.map((group) => [group.key, group.rollup.total]));
    expect(byKey.get('Game.Inventory')).toBe(2);
    expect(byKey.get('Game.Combat')).toBe(2);
  });

  it('gives a lens under a tagged area the area’s facets, so facet: finds the lens', async () => {
    const ids = await seedTree();
    await h.service.setFacet(h.nate, {
      node: { id: ids.combat },
      key: 'discipline',
      value: 'eng',
    });

    const lens = await h.service.createLens(h.nate, {
      parent: { id: ids.combat },
      title: 'Combat work',
      slug: 'CombatWork',
      query: 'in:Game.Combat',
    });

    // The insert trigger from 0007 resolved the lens node's facets at creation.
    expect(lens.lens.node.facetsResolved).toEqual({ discipline: ['eng'] });

    // And `kind:lens` plus the inherited facet finds it, which is what makes a lens findable the
    // same way everything else is.
    const found = await h.service.evaluateLens(
      h.nate,
      { query: 'kind:lens facet:discipline=eng' },
      {},
    );
    expect(found.rows.map((row) => row.node.id)).toEqual([lens.lens.node.id]);
  });

  it('carries each row’s edges, so a client draws dependencies without a request per row', async () => {
    const ids = await seedTree();
    await h.service.createEdge(h.nate, {
      kind: 'blocks',
      src: { id: ids.gridLayout },
      dst: { id: ids.iconSet },
      note: 'grid first',
    });

    const result = await h.service.evaluateLens(h.nate, { query: 'facet:system=ui' }, {});
    const blocked = result.rows.find((row) => row.node.id === ids.iconSet)!;
    const blocker = result.rows.find((row) => row.node.id === ids.gridLayout)!;

    expect(blocked.edges).toMatchObject([
      { kind: 'blocks', direction: 'in', nodeId: ids.gridLayout, note: 'grid first' },
    ]);
    // The same edge, from the other end, with the direction flipped — and the other node's
    // category, which is what says whether it is still blocking.
    expect(blocker.edges).toMatchObject([
      { kind: 'blocks', direction: 'out', nodeId: ids.iconSet, stateCategory: 'active' },
    ]);
  });

  it('excludes archived work unless asked, and asks by itself when the query says so', async () => {
    const ids = await seedTree();
    await h.service.archiveNode(h.nate, { node: { id: ids.stale }, includeDescendants: false });

    const live = await h.service.evaluateLens(h.nate, { query: 'facet:system=ui' }, {});
    expect(live.rollup.total).toBe(3);

    const asked = await h.service.evaluateLens(
      h.nate,
      { query: 'facet:system=ui' },
      { includeArchived: true, limit: 50 },
    );
    expect(asked.rollup.total).toBe(4);

    // `is:archived` is a query about archived work, so it does not need the switch as well.
    const byQuery = await h.service.evaluateLens(
      h.nate,
      { query: 'facet:system=ui is:archived' },
      {},
    );
    expect(byQuery.rows.map((row) => row.node.id)).toEqual([ids.stale]);
  });

  it('reports a clause it could not push instead of applying it silently', async () => {
    await seedTree();
    // A JavaScript regular expression cannot be pushed into Postgres, and this evaluator reports
    // rather than post-filters, so that the rows, the rollup, and the groups describe one set.
    const result = await h.service.evaluateLens(h.nate, { query: 'facet:system=ui /HUD/' }, {});
    expect(result.unsupported).toEqual(['/HUD/']);
    expect(result.rollup.total).toBe(4);
  });
});

describe('the lens: filter', () => {
  it('expands a reference at evaluation, against the referenced lens’s CURRENT query', async () => {
    const ids = await seedTree();
    const base = await h.service.createLens(h.nate, {
      title: 'UI',
      slug: 'UI',
      query: 'facet:system=ui',
    });
    const narrowed = await h.service.createLens(h.nate, {
      title: 'UI blocked',
      slug: 'UIBlocked',
      query: 'lens:UI is:blocked',
    });

    const first = await h.service.evaluateLens(h.nate, { lens: { id: narrowed.lens.node.id } });
    expect(first.rows.map((row) => row.node.id)).toEqual([ids.stale]);
    expect(first.query).toContain('facet:system=ui');

    // Editing the referenced lens changes the referring one. That is the property inlining at
    // parse time would have destroyed.
    await h.service.updateLens(h.nate, { id: base.lens.node.id }, { query: 'in:Game.Inventory' });
    const second = await h.service.evaluateLens(h.nate, { lens: { id: narrowed.lens.node.id } });
    expect(second.rows).toHaveLength(0);
  });

  it('refuses a cycle by name rather than hanging', async () => {
    const a = await h.service.createLens(h.nate, { title: 'A', slug: 'A', query: 'is:open' });
    await h.service.createLens(h.nate, { title: 'B', slug: 'B', query: 'lens:A' });
    await h.service.updateLens(h.nate, { id: a.lens.node.id }, { query: 'lens:B' });

    const failure = await h.service
      .evaluateLens(h.nate, { lens: { id: a.lens.node.id } })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(CycleError);
    expect((failure as CycleError).details.cycle).toEqual(['B', 'A', 'B']);
    expect((failure as CycleError).message).toContain('references itself');
  });

  it('refuses a self-reference', async () => {
    const a = await h.service.createLens(h.nate, { title: 'A', slug: 'A', query: 'is:open' });
    await h.service.updateLens(h.nate, { id: a.lens.node.id }, { query: 'lens:A' });
    await expect(
      h.service.evaluateLens(h.nate, { lens: { id: a.lens.node.id } }),
    ).rejects.toBeInstanceOf(CycleError);
  });

  it('refuses a reference to a node that is not a lens', async () => {
    const task = await h.service.createNode(h.nate, { title: 'Task', slug: 'Task', kind: 'task' });
    await expect(h.service.evaluateLens(h.nate, { query: 'lens:Task' }, {})).rejects.toMatchObject({
      code: 'not_found',
      details: { nodeId: task.node.id },
    });
  });
});

describe('pagination', () => {
  it('DOES NOT OVERLAP AT A PAGE BOUNDARY. The anchor row is resolved by id', async () => {
    // Each create is its own transaction, so `updated_at` differs by microseconds — which is
    // exactly the case a millisecond-truncated cursor gets wrong, repeatedly and only for rows
    // whose microseconds happen to be non-zero.
    const made: string[] = [];
    for (let index = 0; index < 5; index++) {
      const created = await h.service.createNode(h.nate, {
        title: `Task ${index}`,
        slug: `Task${index}`,
        kind: 'task',
      });
      made.push(created.node.id);
    }

    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      const result = await h.service.evaluateLens(
        h.nate,
        { query: 'kind:task' },
        { limit: 2, ...(cursor === undefined ? {} : { cursor }) },
      );
      seen.push(...result.rows.map((row) => row.node.id));
      if (!result.hasMore) break;
      cursor = result.nextCursor!;
    }

    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
    expect(new Set(seen)).toEqual(new Set(made));
  });

  it('counts the whole match set on every page, not the page', async () => {
    await seedTree();
    const first = await h.service.evaluateLens(h.nate, { query: 'facet:system=ui' }, { limit: 1 });
    expect(first.rows).toHaveLength(1);
    expect(first.rollup.total).toBe(4);
    expect(first.hasMore).toBe(true);
  });
});

describe('authorization', () => {
  /**
   * A scoped credential, presented by an admin.
   *
   * The assertion pair below is the whole of what a scope means for a lens, and the first half
   * surprises people: READ IS NEVER ATTENUATED. `authorize.ts` says so in its header,
   * `GRANTABLE_ACTIONS` has no `read` entry, and `scopedAuthorizer`'s first rule returns before
   * any containment check. So a token scoped to `Game.Combat` evaluates a lens over the whole
   * tree and sees every row — and cannot create, edit, or archive one outside its subtree.
   *
   * That is the design, not a gap: the job of a scope is to stop an agent reorganising the art
   * pipeline, not to stop it reading a design doc. Pinning it here means a future change that
   * quietly makes reads scope-dependent fails a test that says why it should not.
   */
  function scoped(subtrees: { id: string; path: string }[]): Caller {
    return {
      principal: h.nate,
      scope: { paths: subtrees.map((subtree) => ({ nodeId: subtree.id, path: subtree.path })) },
    };
  }

  it('does not attenuate reads: a scoped caller evaluates the whole tree', async () => {
    const ids = await seedTree();
    const combat = { id: ids.combat, path: 'Game.Combat' };
    const unscoped = await h.service.evaluateLens(h.nate, { query: 'facet:system=ui' }, {});
    const narrow = await h.service.evaluateLens(scoped([combat]), { query: 'facet:system=ui' }, {});

    expect(narrow.rollup).toEqual(unscoped.rollup);
    expect(narrow.rows.map((row) => row.node.id).sort()).toEqual(
      unscoped.rows.map((row) => row.node.id).sort(),
    );
  });

  it('DOES attenuate the writes: a scoped caller cannot make a lens outside its subtree', async () => {
    const ids = await seedTree();
    const combat = [{ id: ids.combat, path: 'Game.Combat' }];

    await expect(
      h.service.createLens(scoped(combat), {
        parent: { id: ids.inventory },
        title: 'Nope',
        query: 'is:open',
      }),
    ).rejects.toMatchObject({ code: 'forbidden' });

    const allowed = await h.service.createLens(scoped(combat), {
      parent: { id: ids.combat },
      title: 'Combat UI',
      slug: 'CombatUI',
      query: 'in:Game.Combat',
    });
    expect(allowed.lens.node.path).toBe('Game.Combat.CombatUI');
  });
});
