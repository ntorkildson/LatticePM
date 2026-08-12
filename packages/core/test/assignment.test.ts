import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Principal } from '@lattice/schema';
import { ForbiddenError, NotFoundError } from '../src/errors.js';
import { ensurePrincipal } from '../src/principals.js';
import { createHarness, type Harness } from './helpers/harness.js';

/**
 * Owner and PM (M3 ask #2), and the `assign` verb finally acquiring call sites.
 *
 * Two things are being pinned down here and they are easy to conflate:
 *
 *   1. `pm_id` is a second assignment column and it behaves exactly like `assignee_id`, including
 *      accepting a principal of any `kind`. An agent can own a node and an agent can run one.
 *
 *   2. Setting either of them is `assign`, not `write`. This TAKES SOMETHING AWAY from a
 *      contractor who holds a write grant and no assign grant, deliberately, and the test that
 *      proves it is the point of the change rather than a regression to be softened.
 */

let h: Harness;

async function tree(): Promise<{ game: string; audio: string }> {
  const game = await h.service.createNode(h.nate, { title: 'Game', kind: 'area' });
  const audio = await h.service.createNode(h.nate, {
    parent: { id: game.node.id },
    title: 'Audio',
    kind: 'feature',
  });
  return { game: game.node.id, audio: audio.node.id };
}

async function contractorWith(actions: ('write' | 'assign')[], nodeId: string): Promise<Principal> {
  const dana = await ensurePrincipal(h.db, {
    kind: 'human',
    handle: 'dana',
    displayName: 'Dana',
    role: 'contractor',
  });
  await h.service.createPathGrant(h.nate, {
    principalId: dana.id,
    node: { id: nodeId },
    actions,
  });
  return dana;
}

beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
});
afterAll(async () => {
  await h.close();
});

describe('the PM field', () => {
  it('is a second assignment on a node, set at creation and readable everywhere', async () => {
    const t = await tree();
    const created = await h.service.createNode(h.nate, {
      parent: { id: t.audio },
      title: 'Mixer',
      kind: 'task',
      assigneeId: h.nate.id,
      pmId: h.agent.id,
    });

    expect(created.node.assigneeId).toBe(h.nate.id);
    expect(created.node.pmId).toBe(h.agent.id);

    const read = await h.service.getNode(h.nate, { id: created.node.id });
    expect(read.node.pmId).toBe(h.agent.id);
  });

  it('is patched and cleared independently of the assignee', async () => {
    const t = await tree();
    await h.service.patchNode(h.nate, { id: t.audio }, { pmId: h.agent.id });
    expect((await h.service.getNode(h.nate, { id: t.audio })).node.pmId).toBe(h.agent.id);

    await h.service.patchNode(h.nate, { id: t.audio }, { pmId: null });
    const cleared = await h.service.getNode(h.nate, { id: t.audio });
    expect(cleared.node.pmId).toBeNull();
    expect(cleared.node.assigneeId).toBeNull();
  });

  /** Ask #2, stated as plainly as it can be: an agent is assignable like anybody else. */
  it('ACCEPTS AN AGENT, as owner and as PM, exactly as it accepts a human', async () => {
    const t = await tree();
    const secondAgent = await ensurePrincipal(h.db, {
      kind: 'agent',
      handle: 'audio-bot',
      displayName: 'Audio bot',
    });

    await h.service.patchNode(
      h.nate,
      { id: t.audio },
      { assigneeId: h.agent.id, pmId: secondAgent.id },
    );

    const node = await h.service.getNode(h.nate, { id: t.audio });
    expect(node.node.assigneeId).toBe(h.agent.id);
    expect(node.node.pmId).toBe(secondAgent.id);

    const brief = await h.service.getNodeBrief(h.nate, { id: t.audio });
    expect(brief.assignee?.kind).toBe('agent');
    expect(brief.pm?.handle).toBe('audio-bot');
  });

  it('refuses a principal that does not exist, by name of the field that was wrong', async () => {
    const t = await tree();
    await expect(
      h.service.patchNode(
        h.nate,
        { id: t.audio },
        { pmId: '00000000-0000-4000-8000-000000000000' },
      ),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('travels on the node.updated event beside every other changed field', async () => {
    const t = await tree();
    await h.service.patchNode(h.nate, { id: t.audio }, { pmId: h.agent.id, title: 'Audio v2' });

    const events = await h.service.listEvents(h.nate, { nodeId: t.audio });
    const updated = events.filter((event) => event.kind === 'node.updated').at(-1);
    expect(updated?.payload.fields).toEqual(expect.arrayContaining(['title', 'pmId']));
    expect((updated?.payload.to as Record<string, unknown>).pmId).toBe(h.agent.id);
  });

  it('is indexed, so "what am I running" is not a sequential scan', async () => {
    const index = await h.db.execute<{ indexdef: string }>(
      sql`SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'node_pm'`,
    );
    expect(index.rows[0]?.indexdef).toMatch(/pm_id.*WHERE \(pm_id IS NOT NULL\)/s);
  });
});

describe('the brief and the search corpus carry the PM', () => {
  it('names the PM of a notable child by handle, the way it names the assignee', async () => {
    const t = await tree();
    await h.service.createNode(h.nate, {
      parent: { id: t.audio },
      title: 'Mixer',
      kind: 'task',
      assigneeId: h.nate.id,
      pmId: h.agent.id,
    });

    const brief = await h.service.getNodeBrief(h.nate, { id: t.audio });
    expect(brief.children.notable[0]?.assignee).toBe('nate');
    expect(brief.children.notable[0]?.pm).toBe('inv-pm');
  });

  it('projects the PM handle into the corpus, so the client index can filter on it', async () => {
    const t = await tree();
    await h.service.patchNode(h.nate, { id: t.audio }, { pmId: h.agent.id });

    const corpus = await h.service.readNodeCorpus(h.nate);
    const audio = corpus.docs.find((doc) => doc.path === 'Game.Audio');
    expect(audio?.pm).toBe('inv-pm');
    expect(corpus.docs.find((doc) => doc.path === 'Game')?.pm).toBeNull();
  });
});

describe('the assign verb', () => {
  it('lets a contractor with write AND assign change an assignee', async () => {
    const t = await tree();
    const dana = await contractorWith(['write', 'assign'], t.audio);

    await h.service.patchNode(dana, { id: t.audio }, { assigneeId: dana.id });
    expect((await h.service.getNode(h.nate, { id: t.audio })).node.assigneeId).toBe(dana.id);
  });

  /**
   * THE TIGHTENING. Before M3 this succeeded, because `patchNode` authorized `write` for
   * everything on the patch. It is now a denial, and that is the intended behaviour of a verb
   * whose only reason to exist is this distinction.
   */
  it('REFUSES a contractor holding write but not assign, which M2 allowed', async () => {
    const t = await tree();
    const dana = await contractorWith(['write'], t.audio);

    // The write half of their grant still works.
    await h.service.patchNode(dana, { id: t.audio }, { title: 'Audio, retitled' });

    await expect(
      h.service.patchNode(dana, { id: t.audio }, { assigneeId: dana.id }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      h.service.patchNode(dana, { id: t.audio }, { pmId: dana.id }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('requires BOTH verbs for a patch that touches both kinds of field', async () => {
    const t = await tree();
    const dana = await contractorWith(['assign'], t.audio);

    // Assign alone is enough for an assignment-only patch.
    await h.service.patchNode(dana, { id: t.audio }, { pmId: dana.id });

    // And not enough once the patch also carries a plain field.
    await expect(
      h.service.patchNode(dana, { id: t.audio }, { pmId: h.nate.id, title: 'nope' }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('is required to CREATE a node with an owner or a PM, checked against the parent', async () => {
    const t = await tree();
    const dana = await contractorWith(['write'], t.audio);

    // A plain create under the granted subtree is fine.
    const plain = await h.service.createNode(dana, {
      parent: { id: t.audio },
      title: 'Reverb',
      kind: 'task',
    });
    expect(plain.node.assigneeId).toBeNull();

    await expect(
      h.service.createNode(dana, {
        parent: { id: t.audio },
        title: 'Delay',
        kind: 'task',
        assigneeId: dana.id,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('costs a member and an admin nothing: they hold every verb', async () => {
    const t = await tree();
    const casey = await ensurePrincipal(h.db, {
      kind: 'human',
      handle: 'casey',
      displayName: 'Casey',
      role: 'member',
    });
    await h.service.patchNode(casey, { id: t.audio }, { assigneeId: casey.id, pmId: h.nate.id });
    const node = await h.service.getNode(h.nate, { id: t.audio });
    expect(node.node.assigneeId).toBe(casey.id);
    expect(node.node.pmId).toBe(h.nate.id);
  });

  it('is keyed on the fields PRESENT, not the fields that would change', async () => {
    const t = await tree();
    await h.service.patchNode(h.nate, { id: t.audio }, { assigneeId: h.nate.id });
    const dana = await contractorWith(['write'], t.audio);

    // Re-sending the value the node already holds is still an assignment, so it is still denied.
    // Otherwise a caller could probe a node by watching which no-op patches succeed.
    await expect(
      h.service.patchNode(dana, { id: t.audio }, { assigneeId: h.nate.id }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });
});
