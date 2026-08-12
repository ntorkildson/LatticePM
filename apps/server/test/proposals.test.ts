import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ensurePrincipal, issueToken } from '@lattice/core';
import { LatticeClient, proposalFromError, LatticeApiError } from '@lattice/sdk';
import { createApiHarness, raw, type ApiHarness } from './helpers/harness.js';

/**
 * The proposal gate, over HTTP.
 *
 * The gate itself lives in `packages/core` and is tested there. What is transport — and so what
 * is tested here — is the shape of the refusal: an agent's destructive call has to come back as
 * a `409` whose body carries THE PROPOSAL, not just its id and not just the word "conflict".
 * That is the difference between an agent that reports "I have asked for this and nate has to
 * confirm it" and an agent that retries the same call forever.
 *
 * Everything else below exists to pin the boundary either side of that: the same call from a
 * human executes directly, approving applies the original operation as the approver, rejecting
 * does not, and an agent cannot approve — including its own request, which is the case the whole
 * mechanism exists for.
 */

let h: ApiHarness;

interface Fixture {
  game: { id: string; path: string };
  audio: { id: string; path: string };
}

async function node(title: string, parentId?: string): Promise<{ id: string; path: string }> {
  const response = await raw(h, 'POST', '/nodes', {
    body: {
      ...(parentId === undefined ? {} : { parent: { id: parentId } }),
      title,
      kind: 'area',
    },
  });
  expect(response.status).toBe(201);
  return (response.body as { node: { id: string; path: string } }).node;
}

async function fixture(): Promise<Fixture> {
  const game = await node('Game');
  const audio = await node('Audio', game.id);
  return { game, audio };
}

/** Rows in `proposal`, straight from the table — a 409 that persisted nothing is a lie. */
async function proposalRows(): Promise<{ id: string; status: string; operation: string }[]> {
  const result = await h.db.execute<{ id: string; status: string; operation: string }>(sql`
    SELECT id, status, operation FROM proposal ORDER BY created_at
  `);
  return result.rows;
}

beforeAll(async () => {
  h = await createApiHarness({ realtime: false });
});
afterAll(async () => {
  await h.close();
});
beforeEach(async () => {
  await h.reset();
});

describe('an agent’s destructive call', () => {
  it('answers 409 with the whole proposal in the envelope, and really persists it', async () => {
    const { audio } = await fixture();

    const response = await raw(h, 'POST', `/nodes/${audio.id}/archive`, {
      token: h.agentToken,
      body: {},
    });

    expect(response.status).toBe(409);
    const envelope = response.body as {
      error: {
        code: string;
        details: { proposal: { id: string; status: string; summary: string; nodeId: string } };
      };
    };
    expect(envelope.error.code).toBe('proposal_required');

    // The whole row, not a bare id. An agent handed this can say what a human will be reading.
    const proposal = envelope.error.details.proposal;
    expect(proposal).toMatchObject({
      status: 'pending',
      operation: 'archiveNode',
      nodeId: audio.id,
      proposedBy: h.agent.id,
      targetPath: audio.path,
    });
    expect(proposal.summary).toContain(audio.path);

    // It outlived the transaction it prevented, which is the whole trick.
    const rows = await proposalRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: proposal.id, status: 'pending' });

    // And the write did NOT happen.
    const after = await raw(h, 'GET', `/nodes/${audio.id}`);
    expect((after.body as { node: { archivedAt: string | null } }).node.archivedAt).toBeNull();

    // The announcement, in the target node's channel, where humans already are (0006 G4).
    const messages = await raw(h, 'GET', `/nodes/${audio.id}/messages`);
    const bodies = JSON.stringify((messages.body as { messages: unknown[] }).messages);
    expect(bodies).toContain('proposal');
    expect(bodies).toContain(proposal.id);
  });

  it('is reachable through the SDK as a decoded proposal, not as an opaque conflict', async () => {
    const { audio } = await fixture();
    const agentClient = new LatticeClient({ baseUrl: h.baseUrl, token: h.agentToken });

    const error = await agentClient.nodes.archive(audio.id).then(
      () => null,
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(LatticeApiError);
    expect((error as LatticeApiError).code).toBe('proposal_required');

    const proposal = proposalFromError(error);
    expect(proposal).not.toBeNull();
    expect(proposal!.status).toBe('pending');
    expect(proposal!.createdAt).toBeInstanceOf(Date);

    // Any other failure decodes to null rather than throwing a second error on an error path.
    expect(proposalFromError(new Error('unrelated'))).toBeNull();
  });

  it('gates only the destructive half: an agent still does ordinary work directly', async () => {
    const { audio } = await fixture();

    // Editing a title, posting, and creating a node are all direct. An agent that has to ask
    // permission to do ordinary work is an agent nobody switches on.
    expect(
      (
        await raw(h, 'PATCH', `/nodes/${audio.id}`, {
          token: h.agentToken,
          body: { title: 'Sound' },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await raw(h, 'POST', '/nodes', {
          token: h.agentToken,
          body: { parent: { id: audio.id }, title: 'Mixer', kind: 'task' },
        })
      ).status,
    ).toBe(201);
    expect(await proposalRows()).toHaveLength(0);
  });

  it('does the same for a human, except it just happens', async () => {
    const { audio } = await fixture();

    const response = await raw(h, 'POST', `/nodes/${audio.id}/archive`, { body: {} });
    expect(response.status).toBe(200);

    const after = await raw(h, 'GET', `/nodes/${audio.id}`);
    expect((after.body as { node: { archivedAt: string | null } }).node.archivedAt).not.toBeNull();
    expect(await proposalRows()).toHaveLength(0);
  });

  it('cannot propose its way out of a path scope', async () => {
    const { game, audio } = await fixture();
    const art = await node('Art', game.id);

    const scoped = await issueToken(h.db, {
      principalId: h.agent.id,
      name: 'audio agent',
      scope: { paths: [{ path: audio.path }] },
    });

    // The underlying action is authorized BEFORE the gate fires, against the proposing agent and
    // through the same scoped authorizer its token produced. So this is a 403, not a proposal.
    const outside = await raw(h, 'POST', `/nodes/${art.id}/archive`, {
      token: scoped.token,
      body: {},
    });
    expect(outside.status).toBe(403);
    expect(await proposalRows()).toHaveLength(0);

    const inside = await raw(h, 'POST', `/nodes/${audio.id}/archive`, {
      token: scoped.token,
      body: {},
    });
    expect(inside.status).toBe(409);
    expect(await proposalRows()).toHaveLength(1);
  });
});

describe('deciding', () => {
  async function pendingArchive(): Promise<{ id: string; audio: { id: string; path: string } }> {
    const { audio } = await fixture();
    const response = await raw(h, 'POST', `/nodes/${audio.id}/archive`, {
      token: h.agentToken,
      body: {},
    });
    expect(response.status).toBe(409);
    const id = (response.body as { error: { details: { proposal: { id: string } } } }).error.details
      .proposal.id;
    return { id, audio };
  }

  it('applies the original operation on approval, attributing both principals', async () => {
    const { id, audio } = await pendingArchive();

    const approved = await raw(h, 'POST', `/proposals/${id}/approve`, {
      body: { note: 'yes, that branch is finished' },
    });

    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({
      proposal: {
        id,
        status: 'applied',
        decidedBy: h.nate.id,
        proposedBy: h.agent.id,
        decisionNote: 'yes, that branch is finished',
      },
    });
    expect((approved.body as { eventSeqs: string[] }).eventSeqs.length).toBeGreaterThanOrEqual(2);

    const after = await raw(h, 'GET', `/nodes/${audio.id}`);
    expect((after.body as { node: { archivedAt: string | null } }).node.archivedAt).not.toBeNull();

    // Attribution for a proposal is two names or it is misleading.
    const events = await raw(h, 'GET', '/events?limit=200');
    const applied = (
      events.body as { events: { kind: string; payload: Record<string, unknown> }[] }
    ).events.find((event) => event.kind === 'proposal.applied');
    expect(applied?.payload).toMatchObject({
      proposed_by: h.agent.id,
      approved_by: h.nate.id,
    });
  });

  it('changes nothing on rejection, and refuses a second decision', async () => {
    const { id, audio } = await pendingArchive();

    const rejected = await raw(h, 'POST', `/proposals/${id}/reject`, {
      body: { note: 'not yet' },
    });
    expect(rejected.status).toBe(200);
    expect(rejected.body).toMatchObject({
      proposal: { status: 'rejected', decisionNote: 'not yet' },
    });

    const after = await raw(h, 'GET', `/nodes/${audio.id}`);
    expect((after.body as { node: { archivedAt: string | null } }).node.archivedAt).toBeNull();

    const again = await raw(h, 'POST', `/proposals/${id}/approve`, { body: {} });
    expect(again.status).toBe(409);
  });

  it('refuses an agent, including the agent that proposed it', async () => {
    const { id } = await pendingArchive();

    for (const verb of ['approve', 'reject']) {
      const response = await raw(h, 'POST', `/proposals/${id}/${verb}`, {
        token: h.agentToken,
        body: {},
      });
      expect(response.status, verb).toBe(403);
      expect(JSON.stringify(response.body)).toContain('only a human');
    }

    // Withdrawal is the one decision path an agent may walk: it removes rather than applies.
    const withdrawn = await raw(h, 'POST', `/proposals/${id}/withdraw`, {
      token: h.agentToken,
      body: {},
    });
    expect(withdrawn.status).toBe(200);
    expect(withdrawn.body).toMatchObject({ proposal: { status: 'withdrawn' } });
  });

  it('refuses an approver who could not perform the operation themselves', async () => {
    const { id, audio } = await pendingArchive();

    const dana = await ensurePrincipal(h.db, {
      kind: 'human',
      handle: 'dana',
      displayName: 'Dana',
      role: 'contractor',
    });
    const danaToken = (await issueToken(h.db, { principalId: dana.id, name: 'dana' })).token;

    // A contractor with no grant over Audio. Approving is authorized as the UNDERLYING action —
    // "may you archive this", not "may you approve things" — so an approver cannot launder an
    // operation they could not perform.
    const refused = await raw(h, 'POST', `/proposals/${id}/approve`, {
      token: danaToken,
      body: {},
    });
    expect(refused.status).toBe(403);

    const grant = await raw(h, 'POST', '/grants', {
      body: { principalId: dana.id, node: { id: audio.id }, actions: ['write'] },
    });
    expect(grant.status).toBe(201);

    const allowed = await raw(h, 'POST', `/proposals/${id}/approve`, {
      token: danaToken,
      body: {},
    });
    expect(allowed.status).toBe(200);
  });

  it('refuses a stale proposal loudly rather than applying it to something else', async () => {
    const { game, audio } = await fixture();
    const elsewhere = await node('Tech', game.id);

    const proposed = await raw(h, 'POST', `/nodes/${audio.id}/archive`, {
      token: h.agentToken,
      body: {},
    });
    const id = (proposed.body as { error: { details: { proposal: { id: string } } } }).error.details
      .proposal.id;

    const moved = await raw(h, 'POST', `/nodes/${audio.id}/move`, {
      body: { newParent: { id: elsewhere.id } },
    });
    expect(moved.status).toBe(200);

    const approved = await raw(h, 'POST', `/proposals/${id}/approve`, { body: {} });
    expect(approved.status).toBe(409);
    expect(JSON.stringify(approved.body)).toContain('has since moved');
  });
});

describe('reading the queue', () => {
  it('lists what is waiting under a branch, and defaults to pending', async () => {
    const { game, audio } = await fixture();
    const art = await node('Art', game.id);

    for (const target of [audio.id, art.id]) {
      const response = await raw(h, 'POST', `/nodes/${target}/archive`, {
        token: h.agentToken,
        body: {},
      });
      expect(response.status).toBe(409);
    }

    const all = await raw(h, 'GET', `/proposals?node=${game.path}`);
    expect(all.status).toBe(200);
    expect((all.body as { proposals: unknown[] }).proposals).toHaveLength(2);

    // The subtree is included by default; asking for the branch node alone excludes both.
    const shallow = await raw(h, 'GET', `/proposals?node=${game.path}&includeSubtree=false`);
    expect((shallow.body as { proposals: unknown[] }).proposals).toHaveLength(0);

    const oneBranch = await raw(h, 'GET', `/proposals?node=${audio.path}`);
    expect((oneBranch.body as { proposals: { nodeId: string }[] }).proposals).toHaveLength(1);
    expect((oneBranch.body as { proposals: { nodeId: string }[] }).proposals[0]!.nodeId).toBe(
      audio.id,
    );

    // Reject one; it leaves the default listing and comes back under `status`.
    const id = (all.body as { proposals: { id: string }[] }).proposals[0]!.id;
    expect((await raw(h, 'POST', `/proposals/${id}/reject`, { body: {} })).status).toBe(200);

    expect(
      ((await raw(h, 'GET', `/proposals?node=${game.path}`)).body as { proposals: unknown[] })
        .proposals,
    ).toHaveLength(1);
    expect(
      (
        (await raw(h, 'GET', `/proposals?node=${game.path}&status=rejected`)).body as {
          proposals: unknown[];
        }
      ).proposals,
    ).toHaveLength(1);
    expect(
      (
        (await raw(h, 'GET', `/proposals?node=${game.path}&status=all`)).body as {
          proposals: unknown[];
        }
      ).proposals,
    ).toHaveLength(2);

    // And filtering by proposer, which is how "what has this agent asked for" is answered.
    const mine = await raw(h, 'GET', `/proposals?status=all&proposedBy=${h.agent.id}`);
    expect((mine.body as { proposals: unknown[] }).proposals).toHaveLength(2);
    const nobody = await raw(h, 'GET', `/proposals?status=all&proposedBy=${h.nate.id}`);
    expect((nobody.body as { proposals: unknown[] }).proposals).toHaveLength(0);
  });

  it('serves one by id, with a rendered summary', async () => {
    const { audio } = await fixture();
    const proposed = await raw(h, 'POST', `/nodes/${audio.id}/archive`, {
      token: h.agentToken,
      body: {},
    });
    const id = (proposed.body as { error: { details: { proposal: { id: string } } } }).error.details
      .proposal.id;

    const one = await raw(h, 'GET', `/proposals/${id}`);
    expect(one.status).toBe(200);
    expect(one.body).toMatchObject({ id, status: 'pending', operation: 'archiveNode' });
    expect((one.body as { summary: string }).summary).toContain('archive');

    expect((await raw(h, 'GET', '/proposals/00000000-0000-0000-0000-000000000001')).status).toBe(
      404,
    );
  });

  it('drives the whole lifecycle through the SDK', async () => {
    const { audio } = await fixture();
    const agentClient = new LatticeClient({ baseUrl: h.baseUrl, token: h.agentToken });

    await agentClient.nodes.archive(audio.id).catch(() => undefined);

    const pending = await h.client.proposals.list({ node: audio.path });
    expect(pending).toHaveLength(1);
    expect(pending[0]!.summary).toContain(audio.path);

    const fetched = await h.client.proposals.get(pending[0]!.id);
    expect(fetched.id).toBe(pending[0]!.id);

    const decision = await h.client.proposals.approve(fetched.id, { note: 'go ahead' });
    expect(decision.proposal.status).toBe('applied');
    expect(decision.eventSeqs.every((seq) => typeof seq === 'bigint')).toBe(true);
    expect(decision.proposal.appliedAt).toBeInstanceOf(Date);
  });
});

/**
 * The second assignment field (0006 G2) and the verb it costs.
 *
 * `assign` has been in the `Action` union since M1 and had no call site until M3. `pmId` is the
 * milestone that gave it one, so this checks the thing that would otherwise be checked by
 * nothing: that a contractor with `write` over a subtree can edit the work and cannot change who
 * owns it or who is driving it.
 */
describe('pmId over HTTP', () => {
  it('is carried on every node response and accepted by POST and PATCH', async () => {
    const created = await raw(h, 'POST', '/nodes', {
      body: { title: 'Game', kind: 'area', pmId: h.agent.id, assigneeId: h.nate.id },
    });
    expect(created.status).toBe(201);
    expect((created.body as { node: { pmId: string; assigneeId: string } }).node).toMatchObject({
      pmId: h.agent.id,
      assigneeId: h.nate.id,
    });

    const id = (created.body as { node: { id: string } }).node.id;

    const patched = await raw(h, 'PATCH', `/nodes/${id}`, { body: { pmId: h.nate.id } });
    expect(patched.status).toBe(200);
    expect((patched.body as { node: { pmId: string } }).node.pmId).toBe(h.nate.id);

    // Null clears it; an absent key would leave it alone.
    const cleared = await raw(h, 'PATCH', `/nodes/${id}`, { body: { pmId: null } });
    expect((cleared.body as { node: { pmId: string | null } }).node.pmId).toBeNull();

    // Every other read path carries the field too, so a UI does not have to fetch twice.
    const read = await raw(h, 'GET', `/nodes/${id}`);
    expect((read.body as { node: Record<string, unknown> }).node).toHaveProperty('pmId');
    const tree = await raw(h, 'GET', `/nodes/${id}/tree`);
    expect(
      (tree.body as { nodes: { node: Record<string, unknown> }[] }).nodes[0]!.node,
    ).toHaveProperty('pmId');
  });

  it('needs `assign`, not `write`', async () => {
    const game = await node('Game');

    const dana = await ensurePrincipal(h.db, {
      kind: 'human',
      handle: 'dana',
      displayName: 'Dana',
      role: 'contractor',
    });
    const danaToken = (await issueToken(h.db, { principalId: dana.id, name: 'dana' })).token;

    expect(
      (
        await raw(h, 'POST', '/grants', {
          body: { principalId: dana.id, node: { id: game.id }, actions: ['write'] },
        })
      ).status,
    ).toBe(201);

    // Write: allowed by the grant.
    expect(
      (
        await raw(h, 'PATCH', `/nodes/${game.id}`, {
          token: danaToken,
          body: { title: 'Retitled' },
        })
      ).status,
    ).toBe(200);

    // Assignment: a different verb, and she does not hold it.
    for (const patch of [{ pmId: dana.id }, { assigneeId: dana.id }]) {
      const response = await raw(h, 'PATCH', `/nodes/${game.id}`, {
        token: danaToken,
        body: patch,
      });
      expect(response.status, JSON.stringify(patch)).toBe(403);
      expect(JSON.stringify(response.body)).toContain('assign');
    }

    // Re-granting the same subtree replaces the action set — "give Dana assign as well".
    expect(
      (
        await raw(h, 'POST', '/grants', {
          body: { principalId: dana.id, node: { id: game.id }, actions: ['write', 'assign'] },
        })
      ).status,
    ).toBe(201);

    const now = await raw(h, 'PATCH', `/nodes/${game.id}`, {
      token: danaToken,
      body: { pmId: dana.id },
    });
    expect(now.status).toBe(200);
    expect((now.body as { node: { pmId: string } }).node.pmId).toBe(dana.id);
  });

  it('refuses an assignment from a token scoped to `write` only', async () => {
    const game = await node('Game');
    const writeOnly = await issueToken(h.db, {
      principalId: h.nate.id,
      name: 'write only',
      scope: { paths: [{ path: game.path }], actions: ['write'] },
    });

    expect(
      (
        await raw(h, 'PATCH', `/nodes/${game.id}`, {
          token: writeOnly.token,
          body: { title: 'fine' },
        })
      ).status,
    ).toBe(200);

    const assignment = await raw(h, 'PATCH', `/nodes/${game.id}`, {
      token: writeOnly.token,
      body: { pmId: h.agent.id },
    });
    expect(assignment.status).toBe(403);
  });
});
