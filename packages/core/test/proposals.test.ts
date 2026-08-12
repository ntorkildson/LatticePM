import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { MessageBody, Principal } from '@lattice/schema';
import { ConflictError, ForbiddenError } from '../src/errors.js';
import { ProposalRequiredError } from '../src/proposal-gate.js';
import { ensurePrincipal } from '../src/principals.js';
import { issueToken, verifyToken } from '../src/tokens.js';
import type { Caller } from '../src/context.js';
import { createHarness, registerFacet, type Harness } from './helpers/harness.js';

/**
 * The human-confirmation gate (M3 ask #3).
 *
 * Five properties, and each one has a way of being quietly wrong:
 *
 *   * A HUMAN IS UNAFFECTED. The whole M2 surface has to behave identically, or the gate is a
 *     regression wearing a feature's clothes.
 *   * AN AGENT'S DESTRUCTIVE CALL DOES NOT HAPPEN. Not "happens and is logged" — the row must be
 *     unchanged afterwards, which is the assertion that catches a gate placed after the write.
 *   * THE PROPOSAL SURVIVES THE ABORTED TRANSACTION. It is created in a second one, and a test
 *     that only checked the thrown error would not notice if the row rolled back with the
 *     operation it prevented.
 *   * AN AGENT CANNOT PROPOSE WHAT IT COULD NOT DO, including out of its token's scope.
 *   * AN AGENT CANNOT APPROVE. An agent approving an agent is the mechanism switched off.
 */

let h: Harness;

function text(...lines: string[]): MessageBody {
  return lines.map((line) => ({ type: 'text', spans: [{ text: line }] }));
}

async function tree(): Promise<{ game: string; audio: string; mixer: string; art: string }> {
  const game = await h.service.createNode(h.nate, { title: 'Game', kind: 'area' });
  const audio = await h.service.createNode(h.nate, {
    parent: { id: game.node.id },
    title: 'Audio',
    kind: 'feature',
  });
  const mixer = await h.service.createNode(h.nate, {
    parent: { id: audio.node.id },
    title: 'Mixer',
    kind: 'task',
  });
  const art = await h.service.createNode(h.nate, {
    parent: { id: game.node.id },
    title: 'Art',
    kind: 'feature',
  });
  return { game: game.node.id, audio: audio.node.id, mixer: mixer.node.id, art: art.node.id };
}

/** The refusal, unwrapped, so a test can read the proposal off it. */
async function gated(promise: Promise<unknown>): Promise<ProposalRequiredError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ProposalRequiredError) return error;
    throw error;
  }
  throw new Error('expected the operation to be gated, and it went through');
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

// ---------------------------------------------------------------------------
// Humans
// ---------------------------------------------------------------------------

describe('a human principal', () => {
  it('IS ENTIRELY UNAFFECTED: every gated operation still executes directly', async () => {
    const t = await tree();

    await h.service.archiveNode(h.nate, { node: { id: t.mixer } });
    await h.service.unarchiveNode(h.nate, { node: { id: t.mixer } });
    await h.service.moveNode(h.nate, { node: { id: t.mixer }, newParent: { id: t.art } });
    await h.service.setState(h.nate, { node: { id: t.mixer }, state: 'done' });

    const edge = await h.service.createEdge(h.nate, {
      kind: 'blocks',
      src: { id: t.audio },
      dst: { id: t.art },
    });
    await h.service.deleteEdge(h.nate, edge.edge.id);

    const proposals = await h.service.listProposals(h.nate, { status: 'all' });
    expect(proposals).toEqual([]);
  });

  it('is unaffected when a service principal does the same', async () => {
    const t = await tree();
    const importer = await ensurePrincipal(h.db, {
      kind: 'service',
      handle: 'importer',
      displayName: 'Importer',
      role: 'admin',
    });
    await h.service.archiveNode(importer, { node: { id: t.mixer } });
    expect(await h.service.listProposals(h.nate, { status: 'all' })).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Agents
// ---------------------------------------------------------------------------

describe('an agent principal', () => {
  it('does ordinary work directly — the gate is not a general permission model', async () => {
    const t = await tree();

    const created = await h.service.createNode(h.agent, {
      parent: { id: t.audio },
      title: 'Reverb',
      kind: 'task',
    });
    await h.service.patchNode(h.agent, { id: created.node.id }, { objective: 'tune the tail' });
    await h.service.postMessage(h.agent, {
      channel: { id: created.node.id },
      body: text('starting on this'),
    });
    await registerFacet(h.db, 'discipline', ['audio']);
    await h.service.setFacet(h.agent, {
      node: { id: created.node.id },
      key: 'discipline',
      value: 'audio',
    });
    await h.service.createEdge(h.agent, {
      kind: 'relates-to',
      src: { id: created.node.id },
      dst: { id: t.mixer },
    });

    expect(await h.service.listProposals(h.nate, { status: 'all' })).toEqual([]);
  });

  it('moving work into an ACTIVE state is direct; into a terminal one it is not', async () => {
    const t = await tree();
    await h.service.setState(h.agent, { node: { id: t.mixer }, state: 'active' });
    expect((await h.service.getNode(h.nate, { id: t.mixer })).node.state).toBe('active');

    const refusal = await gated(
      h.service.setState(h.agent, { node: { id: t.mixer }, state: 'done' }),
    );
    expect(refusal.operation).toBe('setState');
    expect((await h.service.getNode(h.nate, { id: t.mixer })).node.state).toBe('active');
  });

  it('DOES NOT ARCHIVE. The row is untouched and a pending proposal exists instead', async () => {
    const t = await tree();
    const refusal = await gated(h.service.archiveNode(h.agent, { node: { id: t.audio } }));

    expect(refusal.code).toBe('proposal_required');
    expect(refusal.operation).toBe('archiveNode');
    expect(refusal.proposal).not.toBeNull();
    expect(refusal.proposal?.status).toBe('pending');
    expect(refusal.proposal?.nodeId).toBe(t.audio);
    expect(refusal.proposal?.targetPath).toBe('Game.Audio');
    expect(refusal.proposal?.summary).toBe("archive 'Game.Audio' and everything beneath it");

    // The operation did not happen — this is what a gate placed after the write would fail.
    expect((await h.service.getNode(h.nate, { id: t.audio })).node.archivedAt).toBeNull();
    expect((await h.service.getNode(h.nate, { id: t.mixer })).node.archivedAt).toBeNull();
  });

  it('gates a move, an unarchive, and an edge deletion the same way', async () => {
    const t = await tree();

    const move = await gated(
      h.service.moveNode(h.agent, { node: { id: t.mixer }, newParent: { id: t.art } }),
    );
    expect(move.operation).toBe('moveNode');
    expect((await h.service.getNode(h.nate, { id: t.mixer })).node.path).toBe('Game.Audio.Mixer');

    await h.service.archiveNode(h.nate, { node: { id: t.mixer } });
    const unarchive = await gated(h.service.unarchiveNode(h.agent, { node: { id: t.mixer } }));
    expect(unarchive.operation).toBe('unarchiveNode');
    expect((await h.service.getNode(h.nate, { id: t.mixer })).node.archivedAt).not.toBeNull();

    const edge = await h.service.createEdge(h.nate, {
      kind: 'blocks',
      src: { id: t.art },
      dst: { id: t.audio },
    });
    const del = await gated(h.service.deleteEdge(h.agent, edge.edge.id));
    expect(del.operation).toBe('deleteEdge');
    expect(await h.service.listEdges(h.nate, { id: t.audio })).toHaveLength(1);
  });

  /**
   * The composite path. A gate on `LatticeService.setState` alone would have left this open:
   * `patchNode` reaches `setState` directly, so an agent could have closed a task by patching it.
   */
  it('CANNOT ROUTE AROUND THE GATE by closing a node through patchNode', async () => {
    const t = await tree();
    const refusal = await gated(
      h.service.patchNode(h.agent, { id: t.mixer }, { title: 'Mixer v2', state: 'done' }),
    );
    expect(refusal.operation).toBe('setState');

    // All or nothing: the title change is rolled back with the state change it accompanied.
    const node = await h.service.getNode(h.nate, { id: t.mixer });
    expect(node.node.title).toBe('Mixer');
    expect(node.node.state).not.toBe('done');
  });

  it('announces the proposal in the target node’s channel as a system message', async () => {
    const t = await tree();
    const refusal = await gated(h.service.archiveNode(h.agent, { node: { id: t.audio } }));

    const page = await h.service.listChannelMessages(h.nate, { id: t.audio });
    const announcement = page.messages.find((message) => message.class === 'system');
    expect(announcement).toBeDefined();
    expect(announcement?.id).toBe(refusal.proposal?.messageId);
    expect(announcement?.authorId).toBe(h.agent.id);
    expect(JSON.stringify(announcement?.body)).toContain('inv-pm proposed');
  });

  it('emits proposal.created naming the proposer, the operation, and the params', async () => {
    const t = await tree();
    const refusal = await gated(h.service.archiveNode(h.agent, { node: { id: t.audio } }));

    const events = await h.service.listEvents(h.nate, { nodeId: t.audio });
    const created = events.find((event) => event.kind === 'proposal.created');
    expect(created?.actorId).toBe(h.agent.id);
    expect(created?.payload).toMatchObject({
      proposal_id: refusal.proposal?.id,
      operation: 'archiveNode',
      node_id: t.audio,
      path: 'Game.Audio',
      proposed_by: h.agent.id,
    });
  });

  it('MAY NOT PROPOSE WHAT IT COULD NEVER DO — the authorize runs before the gate', async () => {
    const t = await tree();
    const contractorAgent = await ensurePrincipal(h.db, {
      kind: 'agent',
      handle: 'art-bot',
      displayName: 'Art bot',
      role: 'contractor',
    });
    // A grant over Game.Art only.
    await h.service.createPathGrant(h.nate, {
      principalId: contractorAgent.id,
      node: { id: t.art },
      actions: ['write'],
    });

    await expect(
      h.service.archiveNode(contractorAgent, { node: { id: t.audio } }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(await h.service.listProposals(h.nate, { status: 'all' })).toEqual([]);

    // Inside the grant it becomes a proposal rather than a refusal.
    const refusal = await gated(h.service.archiveNode(contractorAgent, { node: { id: t.art } }));
    expect(refusal.proposal?.nodeId).toBe(t.art);
  });

  /** The obvious attack: use the proposal path as a way out of the token's scope. */
  it('CANNOT PROPOSE ITS WAY OUT OF ITS TOKEN SCOPE', async () => {
    const t = await tree();
    const issued = await issueToken(h.db, {
      principalId: h.agent.id,
      name: 'audio-only',
      scope: { paths: [{ id: t.audio }] },
    });
    const verified = await verifyToken(h.db, issued.token);
    if (!verified.ok) throw new Error('token did not verify');
    const caller: Caller = { principal: verified.principal, scope: verified.scope };

    await expect(h.service.archiveNode(caller, { node: { id: t.art } })).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    expect(await h.service.listProposals(h.nate, { status: 'all' })).toEqual([]);

    // And inside the scope the gate still applies: a scoped agent proposes, it does not act.
    const refusal = await gated(h.service.archiveNode(caller, { node: { id: t.mixer } }));
    expect(refusal.proposal?.nodeId).toBe(t.mixer);
  });
});

// ---------------------------------------------------------------------------
// Deciding
// ---------------------------------------------------------------------------

describe('approving', () => {
  it('executes the operation as the approver and records both names', async () => {
    const t = await tree();
    const refusal = await gated(h.service.archiveNode(h.agent, { node: { id: t.audio } }));
    const id = refusal.proposal!.id;

    const decided = await h.service.approveProposal(h.nate, {
      id,
      note: 'yes, that branch is done',
    });

    expect(decided.proposal.status).toBe('applied');
    expect(decided.proposal.decidedBy).toBe(h.nate.id);
    expect(decided.proposal.proposedBy).toBe(h.agent.id);
    expect(decided.proposal.appliedAt).not.toBeNull();
    expect(decided.proposal.result).toMatchObject({ node_id: t.audio, archived_count: 2 });

    // It actually happened, through the ordinary path — descendants and all.
    const audio = await h.service.getNode(h.nate, { id: t.audio });
    expect(audio.node.archivedAt).not.toBeNull();
    const mixer = await h.service.getNode(h.nate, { id: t.mixer });
    expect(mixer.node.archivedAt).not.toBeNull();

    const events = await h.service.listEvents(h.nate, { nodeId: t.audio });
    const kinds = events.map((event) => event.kind);
    // The operation's own event, attributed to the human, and then the attribution event.
    expect(kinds).toContain('node.archived');
    expect(kinds).toContain('proposal.applied');
    const applied = events.find((event) => event.kind === 'proposal.applied');
    expect(applied?.payload).toMatchObject({ proposed_by: h.agent.id, approved_by: h.nate.id });
    expect(events.find((event) => event.kind === 'node.archived')?.actorId).toBe(h.nate.id);
  });

  it('AN AGENT MAY NOT APPROVE — including its own proposal', async () => {
    const t = await tree();
    const refusal = await gated(h.service.archiveNode(h.agent, { node: { id: t.audio } }));
    const id = refusal.proposal!.id;

    await expect(h.service.approveProposal(h.agent, { id })).rejects.toBeInstanceOf(ForbiddenError);

    const secondAgent = await ensurePrincipal(h.db, {
      kind: 'agent',
      handle: 'reviewer-bot',
      displayName: 'Reviewer bot',
      role: 'admin',
    });
    await expect(h.service.approveProposal(secondAgent, { id })).rejects.toBeInstanceOf(
      ForbiddenError,
    );

    // An admin SERVICE principal is refused too: only a human decides.
    const importer = await ensurePrincipal(h.db, {
      kind: 'service',
      handle: 'importer',
      displayName: 'Importer',
      role: 'admin',
    });
    await expect(h.service.approveProposal(importer, { id })).rejects.toBeInstanceOf(
      ForbiddenError,
    );

    expect((await h.service.getProposal(h.nate, id)).status).toBe('pending');
    expect((await h.service.getNode(h.nate, { id: t.audio })).node.archivedAt).toBeNull();
  });

  it('authorizes the UNDERLYING action against the approver, not "may you approve"', async () => {
    const t = await tree();
    const refusal = await gated(h.service.archiveNode(h.agent, { node: { id: t.audio } }));
    const id = refusal.proposal!.id;

    // A contractor with no grant over Game.Audio is a human, and still may not approve it.
    const dana = await ensurePrincipal(h.db, {
      kind: 'human',
      handle: 'dana',
      displayName: 'Dana',
      role: 'contractor',
    });
    await expect(h.service.approveProposal(dana, { id })).rejects.toBeInstanceOf(ForbiddenError);

    await h.service.createPathGrant(h.nate, {
      principalId: dana.id,
      node: { id: t.audio },
      actions: ['write'],
    });
    const decided = await h.service.approveProposal(dana, { id });
    expect(decided.proposal.decidedBy).toBe(dana.id);
  });

  /**
   * Staleness. The proposal said "move Game.Audio.Mixer under Game.Art"; if `Mixer` has itself
   * moved since, approving would apply an operation the approver never read.
   */
  it('FAILS LOUDLY when the target moved between the proposal and the approval', async () => {
    const t = await tree();
    const refusal = await gated(h.service.archiveNode(h.agent, { node: { id: t.mixer } }));
    const id = refusal.proposal!.id;

    await h.service.moveNode(h.nate, { node: { id: t.mixer }, newParent: { id: t.art } });

    const error = await h.service
      .approveProposal(h.nate, { id })
      .then(() => null)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConflictError);
    expect((error as ConflictError).message).toMatch(/has since moved to 'Game.Art.Mixer'/);

    expect((await h.service.getProposal(h.nate, id)).status).toBe('pending');
    expect((await h.service.getNode(h.nate, { id: t.mixer })).node.archivedAt).toBeNull();
  });

  it('fails loudly when the target was archived between the proposal and the approval', async () => {
    const t = await tree();
    const refusal = await gated(
      h.service.moveNode(h.agent, { node: { id: t.mixer }, newParent: { id: t.art } }),
    );
    const id = refusal.proposal!.id;

    await h.service.archiveNode(h.nate, { node: { id: t.mixer } });

    await expect(h.service.approveProposal(h.nate, { id })).rejects.toBeInstanceOf(ConflictError);
  });

  it('records status=failed and the reason when the operation raises', async () => {
    const t = await tree();
    // Archive the leaf, then let the agent propose restoring it.
    await h.service.archiveNode(h.nate, { node: { id: t.mixer } });
    const refusal = await gated(h.service.unarchiveNode(h.agent, { node: { id: t.mixer } }));
    const id = refusal.proposal!.id;

    // Now archive the parent. `Mixer` is untouched — archive only writes rows whose
    // `archived_at` is null — so the proposal is not stale by path or by archived-ness, and the
    // failure comes from the operation itself refusing to restore under an archived parent.
    await h.service.archiveNode(h.nate, { node: { id: t.audio } });

    await expect(h.service.approveProposal(h.nate, { id })).rejects.toThrow(
      /restore the parent first/,
    );

    const stored = await h.service.getProposal(h.nate, id);
    expect(stored.status).toBe('failed');
    expect(stored.error).toMatch(/restore the parent first/);
    expect(stored.decidedBy).toBe(h.nate.id);

    const events = await h.service.listEvents(h.nate, { nodeId: t.mixer });
    const failed = events.find((event) => event.kind === 'proposal.failed');
    expect(failed?.payload).toMatchObject({ proposed_by: h.agent.id, approved_by: h.nate.id });
  });

  it('refuses a proposal that is no longer pending', async () => {
    const t = await tree();
    const refusal = await gated(h.service.archiveNode(h.agent, { node: { id: t.audio } }));
    const id = refusal.proposal!.id;

    await h.service.approveProposal(h.nate, { id });
    await expect(h.service.approveProposal(h.nate, { id })).rejects.toBeInstanceOf(ConflictError);
  });
});

describe('rejecting and withdrawing', () => {
  it('rejects with a note, leaves the node alone, and emits proposal.rejected', async () => {
    const t = await tree();
    const refusal = await gated(h.service.archiveNode(h.agent, { node: { id: t.audio } }));
    const id = refusal.proposal!.id;

    const decided = await h.service.rejectProposal(h.nate, { id, note: 'we still need this' });
    expect(decided.proposal.status).toBe('rejected');
    expect(decided.proposal.decisionNote).toBe('we still need this');
    expect((await h.service.getNode(h.nate, { id: t.audio })).node.archivedAt).toBeNull();

    const events = await h.service.listEvents(h.nate, { nodeId: t.audio });
    expect(events.find((event) => event.kind === 'proposal.rejected')?.payload).toMatchObject({
      proposed_by: h.agent.id,
      decided_by: h.nate.id,
      note: 'we still need this',
    });
  });

  it('refuses an agent rejecting, for the same reason it refuses one approving', async () => {
    const t = await tree();
    const refusal = await gated(h.service.archiveNode(h.agent, { node: { id: t.audio } }));
    await expect(
      h.service.rejectProposal(h.agent, { id: refusal.proposal!.id }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('lets the PROPOSER withdraw its own pending proposal, agent or not', async () => {
    const t = await tree();
    const refusal = await gated(h.service.archiveNode(h.agent, { node: { id: t.audio } }));
    const id = refusal.proposal!.id;

    const decided = await h.service.withdrawProposal(h.agent, { id });
    expect(decided.proposal.status).toBe('withdrawn');

    const events = await h.service.listEvents(h.nate, { nodeId: t.audio });
    expect(events.some((event) => event.kind === 'proposal.withdrawn')).toBe(true);
  });

  it('refuses somebody else’s withdrawal, even an admin’s — reject it instead', async () => {
    const t = await tree();
    const refusal = await gated(h.service.archiveNode(h.agent, { node: { id: t.audio } }));
    await expect(
      h.service.withdrawProposal(h.nate, { id: refusal.proposal!.id }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe('listing', () => {
  let ids: { game: string; audio: string; mixer: string; art: string };

  beforeEach(async () => {
    ids = await tree();
    await gated(h.service.archiveNode(h.agent, { node: { id: ids.mixer } }));
    await gated(h.service.archiveNode(h.agent, { node: { id: ids.art } }));
  });

  it('defaults to pending, scoped to a node’s subtree', async () => {
    const underAudio = await h.service.listProposals(h.nate, { node: { id: ids.audio } });
    expect(underAudio.map((p) => p.nodeId)).toEqual([ids.mixer]);

    const underGame = await h.service.listProposals(h.nate, { node: { id: ids.game } });
    expect(underGame.map((p) => p.nodeId).sort()).toEqual([ids.art, ids.mixer].sort());
  });

  it('excludes the subtree when asked to', async () => {
    const exact = await h.service.listProposals(h.nate, {
      node: { id: ids.audio },
      includeSubtree: false,
    });
    expect(exact).toEqual([]);
  });

  it('filters by status and by proposer', async () => {
    const pending = await h.service.listProposals(h.nate, { proposedBy: h.agent.id });
    expect(pending).toHaveLength(2);

    await h.service.rejectProposal(h.nate, { id: pending[0]!.id });
    expect(await h.service.listProposals(h.nate, {})).toHaveLength(1);
    expect(await h.service.listProposals(h.nate, { status: 'rejected' })).toHaveLength(1);
    expect(await h.service.listProposals(h.nate, { status: 'all' })).toHaveLength(2);
    expect(await h.service.listProposals(h.nate, { proposedBy: h.nate.id })).toEqual([]);
  });

  it('reads one by id, with a freshly derived summary', async () => {
    const [first] = await h.service.listProposals(h.nate, {});
    const one = await h.service.getProposal(h.nate, first!.id);
    expect(one.summary).toMatch(/^archive '/);
  });
});

describe('the proposal table', () => {
  it('does not leak between tests: TRUNCATE CASCADE reaches it through node', async () => {
    const rows = await h.db.execute<{ count: string }>(sql`SELECT count(*) AS count FROM proposal`);
    expect(Number(rows.rows[0]?.count)).toBe(0);
  });

  it('refuses a half-decided row at the database level', async () => {
    const t = await tree();
    await gated(h.service.archiveNode(h.agent, { node: { id: t.audio } }));
    await expect(
      h.db.execute(sql`UPDATE proposal SET status = 'rejected' WHERE status = 'pending'`),
    ).rejects.toThrow();
  });
});

describe('a contractor agent with a scoped token, end to end', () => {
  it('proposes inside its reach and is refused outside it, in one flow', async () => {
    const t = await tree();
    const bot: Principal = await ensurePrincipal(h.db, {
      kind: 'agent',
      handle: 'audio-bot',
      displayName: 'Audio bot',
      role: 'contractor',
    });
    await h.service.createPathGrant(h.nate, {
      principalId: bot.id,
      node: { id: t.audio },
      actions: ['write', 'post'],
    });
    const issued = await issueToken(h.db, {
      principalId: bot.id,
      name: 'mixer-only',
      scope: { paths: [{ id: t.mixer }] },
    });
    const verified = await verifyToken(h.db, issued.token);
    if (!verified.ok) throw new Error('token did not verify');
    const caller: Caller = { principal: verified.principal, scope: verified.scope };

    // Ordinary work in the intersection of the grant and the scope: direct.
    await h.service.patchNode(caller, { id: t.mixer }, { objective: 'balance the stems' });

    // Destructive work in the intersection: a proposal.
    const refusal = await gated(h.service.archiveNode(caller, { node: { id: t.mixer } }));
    expect(refusal.proposal?.nodeId).toBe(t.mixer);

    // Inside the grant but outside the scope: refused outright, and no proposal.
    await expect(h.service.archiveNode(caller, { node: { id: t.audio } })).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    expect(await h.service.listProposals(h.nate, { status: 'all' })).toHaveLength(1);
  });
});
