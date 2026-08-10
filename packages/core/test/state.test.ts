import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { STATE_CATEGORIES } from '@lattice/schema';
import { createHarness, type Harness } from './helpers/harness.js';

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

/** Create a workflow directly, the way a studio editing its own workflows would. */
async function createWorkflow(
  key: string,
  states: Array<[stateKey: string, category: string]>,
  options: { enforceTransitions?: boolean; transitions?: Array<[string, string]> } = {},
): Promise<string> {
  const inserted = await h.db.execute<{ id: string }>(sql`
    INSERT INTO workflow (key, label, enforce_transitions)
    VALUES (${key}, ${key}, ${options.enforceTransitions ?? false})
    RETURNING id
  `);
  const workflowId = inserted.rows[0]!.id;

  for (const [index, [stateKey, category]] of states.entries()) {
    await h.db.execute(sql`
      INSERT INTO workflow_state (workflow_id, key, label, category, position, is_initial)
      VALUES (${workflowId}::uuid, ${stateKey}, ${stateKey}, ${category}, ${index}, ${index === 0})
    `);
  }
  for (const [from, to] of options.transitions ?? []) {
    await h.db.execute(sql`
      INSERT INTO workflow_transition (workflow_id, from_state, to_state)
      VALUES (${workflowId}::uuid, ${from}, ${to})
    `);
  }
  return workflowId;
}

describe('workflows are data, not code (D2)', () => {
  it('accepts a workflow whose state keys nothing in the codebase has ever seen', async () => {
    const workflowId = await createWorkflow('vo-pipeline', [
      ['script_locked', 'open'],
      ['awaiting_vo', 'blocked'],
      ['recorded', 'active'],
      ['cut_and_mastered', 'done'],
      ['cut_for_scope', 'dropped'],
    ]);

    const created = await h.service.createNode(h.nate, {
      title: 'Barkeep lines',
      kind: 'task',
      workflowId,
    });
    expect(created.node.state).toBe('script_locked');
    expect(created.node.stateCategory).toBe('open');

    const changed = await h.service.setState(h.nate, {
      node: { id: created.node.id },
      state: 'awaiting_vo',
    });
    expect(changed.toState).toBe('awaiting_vo');
    expect(changed.toCategory).toBe('blocked');
    expect(changed.node.stateCategory).toBe('blocked');
  });

  it('ships the example workflows as ordinary editable rows', async () => {
    const art = await h.service.getWorkflowByKey(h.nate, 'art-asset');
    expect(art.states.map((s) => s.key)).toEqual([
      'requested',
      'blockout',
      'first_pass',
      'final',
      'approved',
      'blocked',
      'dropped',
    ]);
    expect(art.states.find((s) => s.key === 'approved')!.category).toBe('done');
    expect(art.enforceTransitions).toBe(false);

    const engineering = await h.service.getWorkflowByKey(h.nate, 'engineering');
    expect(engineering.states.map((s) => s.key).slice(0, 4)).toEqual([
      'todo',
      'in_progress',
      'in_review',
      'merged',
    ]);

    const design = await h.service.getWorkflowByKey(h.nate, 'design');
    expect(design.states.map((s) => s.key).slice(0, 4)).toEqual([
      'idea',
      'drafting',
      'reviewed',
      'locked',
    ]);
  });

  it('every state in every seeded workflow maps to one of the five fixed categories', async () => {
    const result = await h.db.execute<{ category: string }>(
      sql`SELECT DISTINCT category FROM workflow_state`,
    );
    for (const row of result.rows) {
      expect(STATE_CATEGORIES).toContain(row.category);
    }
  });
});

describe('setState — the state must belong to the node workflow', () => {
  it('rejects a state from a different workflow and names the valid ones', async () => {
    const bug = await h.service.createNode(h.nate, { title: 'Crash on load', kind: 'bug' });

    await expect(
      h.service.setState(h.nate, { node: { id: bug.node.id }, state: 'approved' }),
    ).rejects.toMatchObject({
      code: 'invalid_state',
      details: expect.objectContaining({
        state: 'approved',
        workflowKey: 'engineering',
        validStates: ['todo', 'in_progress', 'in_review', 'merged', 'blocked', 'dropped'],
      }),
    });

    // The node is untouched.
    const after = await h.service.getNode(h.nate, { id: bug.node.id });
    expect(after.node.state).toBe('todo');
  });

  it('rejects a state that exists in no workflow at all', async () => {
    const bug = await h.service.createNode(h.nate, { title: 'Crash on load', kind: 'bug' });
    await expect(
      h.service.setState(h.nate, { node: { id: bug.node.id }, state: 'wontfix' }),
    ).rejects.toMatchObject({ code: 'invalid_state' });
  });

  it('accepts every state of the node own workflow', async () => {
    const bug = await h.service.createNode(h.nate, { title: 'Crash on load', kind: 'bug' });
    const engineering = await h.service.getWorkflowByKey(h.nate, 'engineering');

    for (const state of engineering.states) {
      const changed = await h.service.setState(h.nate, {
        node: { id: bug.node.id },
        state: state.key,
      });
      expect(changed.node.state).toBe(state.key);
      expect(changed.node.stateCategory).toBe(state.category);
    }
  });

  it('emits state.changed carrying both the literal states and their categories', async () => {
    const bug = await h.service.createNode(h.nate, { title: 'Crash on load', kind: 'bug' });
    await h.service.setState(h.nate, { node: { id: bug.node.id }, state: 'in_review' });

    const events = await h.service.listEvents(h.nate, { nodeId: bug.node.id });
    const changed = events.filter((e) => e.kind === 'state.changed');
    expect(changed).toHaveLength(1);
    expect(changed[0]!.payload).toMatchObject({
      from: 'todo',
      to: 'in_review',
      from_category: 'open',
      to_category: 'active',
    });
  });
});

describe('state_category can never disagree with state', () => {
  it('is derived by the database, not supplied by the caller', async () => {
    const workflowId = await createWorkflow('audio', [
      ['queued', 'open'],
      ['tracking', 'active'],
      ['mixed', 'done'],
    ]);
    const created = await h.service.createNode(h.nate, {
      title: 'Combat mix',
      kind: 'task',
      workflowId,
    });

    // createNode sends 'open' as a placeholder for the NOT NULL column; the trigger overwrites it.
    await h.service.setState(h.nate, { node: { id: created.node.id }, state: 'mixed' });
    const row = await h.db.execute<{ state: string; state_category: string }>(
      sql`SELECT state, state_category FROM node WHERE id = ${created.node.id}::uuid`,
    );
    expect(row.rows[0]).toEqual({ state: 'mixed', state_category: 'done' });
  });

  it('rejects a raw SQL write that sets a category the workflow does not assign', async () => {
    // This is the real guarantee: not "the service layer is careful" but "the database refuses".
    const bug = await h.service.createNode(h.nate, { title: 'Crash on load', kind: 'bug' });

    await expect(
      h.pool.query('UPDATE node SET state_category = $1 WHERE id = $2', ['done', bug.node.id]),
    ).rejects.toThrow(/node_state_matches_workflow/);

    const row = await h.db.execute<{ state: string; state_category: string }>(
      sql`SELECT state, state_category FROM node WHERE id = ${bug.node.id}::uuid`,
    );
    expect(row.rows[0]).toEqual({ state: 'todo', state_category: 'open' });
  });

  it('corrects a raw SQL write that sets state and a mismatched category together', async () => {
    const bug = await h.service.createNode(h.nate, { title: 'Crash on load', kind: 'bug' });

    // The trigger fires on UPDATE OF state and recomputes the category, so the mismatched value
    // never reaches the row. Either way the pair is consistent afterwards.
    await h.db.execute(
      sql`UPDATE node SET state = 'merged', state_category = 'dropped' WHERE id = ${bug.node.id}::uuid`,
    );
    const row = await h.db.execute<{ state: string; state_category: string }>(
      sql`SELECT state, state_category FROM node WHERE id = ${bug.node.id}::uuid`,
    );
    expect(row.rows[0]).toEqual({ state: 'merged', state_category: 'done' });
  });

  it('rejects a raw SQL write that sets a state outside the node workflow', async () => {
    const bug = await h.service.createNode(h.nate, { title: 'Crash on load', kind: 'bug' });
    await expect(
      h.pool.query('UPDATE node SET state = $1 WHERE id = $2', ['approved', bug.node.id]),
    ).rejects.toThrow(/does not belong to workflow/);
  });

  it('never leaves a node whose category disagrees with its workflow', async () => {
    const workflowId = await createWorkflow('mini', [
      ['a', 'open'],
      ['b', 'active'],
      ['c', 'done'],
    ]);
    for (const state of ['a', 'b', 'c']) {
      const created = await h.service.createNode(h.nate, {
        title: `Node ${state}`,
        slug: `Node${state.toUpperCase()}`,
        kind: 'task',
        workflowId,
        state,
      });
      expect(created.node.state).toBe(state);
    }
    await h.service.createNode(h.nate, { title: 'Bug', kind: 'bug' });

    const disagreeing = await h.db.execute<{ count: string }>(sql`
      SELECT count(*) AS count
        FROM node n
        LEFT JOIN workflow_state ws
          ON ws.workflow_id = n.workflow_id AND ws.key = n.state
       WHERE ws.category IS NULL OR ws.category <> n.state_category
    `);
    expect(Number(disagreeing.rows[0]!.count)).toBe(0);
  });

  it('cascades a recategorised state to every node holding it', async () => {
    // `ON UPDATE CASCADE` on the composite FK: a studio deciding that `in_review` counts as
    // blocked rather than active should not have to migrate its nodes by hand.
    const bugs = await Promise.all([
      h.service.createNode(h.nate, { title: 'Bug one', kind: 'bug', state: 'in_review' }),
      h.service.createNode(h.nate, { title: 'Bug two', kind: 'bug', state: 'in_review' }),
    ]);

    const engineering = await h.service.getWorkflowByKey(h.nate, 'engineering');
    await h.db.execute(sql`
      UPDATE workflow_state SET category = 'blocked'
       WHERE workflow_id = ${engineering.id}::uuid AND key = 'in_review'
    `);

    for (const bug of bugs) {
      const after = await h.service.getNode(h.nate, { id: bug.node.id });
      expect(after.node.state).toBe('in_review');
      expect(after.node.stateCategory).toBe('blocked');
    }
  });
});

describe('transitions', () => {
  it('records a transition graph without enforcing it by default', async () => {
    const bug = await h.service.createNode(h.nate, { title: 'Crash on load', kind: 'bug' });

    // todo -> merged is not adjacent, and the seeded graph is adjacency-only. It is allowed
    // anyway, because M1 does not enforce.
    const changed = await h.service.setState(h.nate, {
      node: { id: bug.node.id },
      state: 'merged',
    });
    expect(changed.node.state).toBe('merged');

    const engineering = await h.service.getWorkflowByKey(h.nate, 'engineering');
    expect(engineering.transitions.length).toBeGreaterThan(0);
    expect(
      engineering.transitions.some((t) => t.fromState === 'todo' && t.toState === 'merged'),
    ).toBe(false);
  });

  it('enforces the graph when the workflow opts in', async () => {
    const workflowId = await createWorkflow(
      'strict',
      [
        ['start', 'open'],
        ['middle', 'active'],
        ['end', 'done'],
      ],
      {
        enforceTransitions: true,
        transitions: [
          ['start', 'middle'],
          ['middle', 'end'],
        ],
      },
    );

    const created = await h.service.createNode(h.nate, {
      title: 'Strict thing',
      kind: 'task',
      workflowId,
    });

    await expect(
      h.service.setState(h.nate, { node: { id: created.node.id }, state: 'end' }),
    ).rejects.toMatchObject({
      code: 'invalid_transition',
      details: expect.objectContaining({
        fromState: 'start',
        toState: 'end',
        allowedTargets: ['middle'],
      }),
    });

    await h.service.setState(h.nate, { node: { id: created.node.id }, state: 'middle' });
    const final = await h.service.setState(h.nate, { node: { id: created.node.id }, state: 'end' });
    expect(final.node.state).toBe('end');
  });

  it('allows setting a node to the state it is already in even under enforcement', async () => {
    const workflowId = await createWorkflow(
      'strict-idempotent',
      [
        ['start', 'open'],
        ['end', 'done'],
      ],
      { enforceTransitions: true, transitions: [['start', 'end']] },
    );
    const created = await h.service.createNode(h.nate, {
      title: 'Idempotent',
      kind: 'task',
      workflowId,
    });
    const changed = await h.service.setState(h.nate, {
      node: { id: created.node.id },
      state: 'start',
    });
    expect(changed.node.state).toBe('start');
  });
});

describe('getSubtree rollups', () => {
  it('rolls up by category across workflows that share no state keys', async () => {
    // This is the whole reason categories exist: a subtree spans disciplines, so `blockout` and
    // `in_review` have to be counted as the same thing.
    const art = await h.service.getWorkflowByKey(h.nate, 'art-asset');
    const root = await h.service.createNode(h.nate, { title: 'Inventory', kind: 'feature' });

    await h.service.createNode(h.nate, {
      parent: { id: root.node.id },
      title: 'Icon set',
      kind: 'task',
      workflowId: art.id,
      state: 'first_pass', // active
    });
    await h.service.createNode(h.nate, {
      parent: { id: root.node.id },
      title: 'Grid layout',
      kind: 'bug',
      state: 'in_review', // active, engineering workflow
    });
    await h.service.createNode(h.nate, {
      parent: { id: root.node.id },
      title: 'Stack split',
      kind: 'bug',
      state: 'merged', // done
    });
    const nested = await h.service.createNode(h.nate, {
      parent: { id: root.node.id },
      title: 'Persistence',
      kind: 'feature',
    });
    await h.service.createNode(h.nate, {
      parent: { id: nested.node.id },
      title: 'Save format',
      kind: 'task',
      workflowId: art.id,
      state: 'blocked',
    });

    const subtree = await h.service.getSubtree(h.nate, { id: root.node.id }, { depth: 1 });
    expect(subtree.map((s) => s.node.path)).toEqual([
      'Inventory',
      'Inventory.GridLayout',
      'Inventory.IconSet',
      'Inventory.Persistence',
      'Inventory.StackSplit',
    ]);

    const rootRow = subtree.find((s) => s.node.path === 'Inventory')!;
    expect(rootRow.depth).toBe(0);
    expect(rootRow.childCount).toBe(4);
    // Counts all descendants, not just the ones inside the depth limit.
    expect(rootRow.rollup).toEqual({
      open: 1, // Persistence, still at its workflow's initial state
      active: 2, // first_pass + in_review
      blocked: 1, // the grandchild
      done: 1, // merged
      dropped: 0,
      total: 5,
    });

    const persistence = subtree.find((s) => s.node.path === 'Inventory.Persistence')!;
    expect(persistence.depth).toBe(1);
    expect(persistence.rollup).toMatchObject({ blocked: 1, total: 1 });

    const leaf = subtree.find((s) => s.node.path === 'Inventory.StackSplit')!;
    expect(leaf.rollup.total).toBe(0);
    expect(leaf.childCount).toBe(0);
  });

  it('honours the depth limit', async () => {
    const root = await h.service.createNode(h.nate, { title: 'Root', kind: 'area' });
    const child = await h.service.createNode(h.nate, {
      parent: { id: root.node.id },
      title: 'Child',
      kind: 'area',
    });
    await h.service.createNode(h.nate, {
      parent: { id: child.node.id },
      title: 'Grandchild',
      kind: 'area',
    });

    expect(
      (await h.service.getSubtree(h.nate, { id: root.node.id }, { depth: 0 })).map(
        (s) => s.node.path,
      ),
    ).toEqual(['Root']);
    expect(
      (await h.service.getSubtree(h.nate, { id: root.node.id }, { depth: 1 })).map(
        (s) => s.node.path,
      ),
    ).toEqual(['Root', 'Root.Child']);
    expect(
      (await h.service.getSubtree(h.nate, { id: root.node.id }, { depth: 2 })).map(
        (s) => s.node.path,
      ),
    ).toEqual(['Root', 'Root.Child', 'Root.Child.Grandchild']);
  });

  it('excludes archived nodes from the tree and from the rollup', async () => {
    const root = await h.service.createNode(h.nate, { title: 'Root', kind: 'area' });
    const keep = await h.service.createNode(h.nate, {
      parent: { id: root.node.id },
      title: 'Keep',
      kind: 'task',
    });
    const drop = await h.service.createNode(h.nate, {
      parent: { id: root.node.id },
      title: 'Drop',
      kind: 'task',
    });
    await h.service.archiveNode(h.nate, { node: { id: drop.node.id } });

    const subtree = await h.service.getSubtree(h.nate, { id: root.node.id }, { depth: 3 });
    expect(subtree.map((s) => s.node.path)).toEqual(['Root', `Root.Keep`]);
    expect(subtree[0]!.rollup.total).toBe(1);
    expect(keep.node.id).toBeDefined();

    const withArchived = await h.service.getSubtree(
      h.nate,
      { id: root.node.id },
      { depth: 3, includeArchived: true },
    );
    expect(withArchived.map((s) => s.node.path)).toEqual(['Root', 'Root.Drop', 'Root.Keep']);
  });
});
