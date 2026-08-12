import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ensurePrincipal } from '@lattice/core';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { createMcpHarness, resultJson, type McpHarness } from './helpers/harness.js';
import { seedStudioTree } from './helpers/fixture.js';

/**
 * The human-confirmation gate, from an agent's side of the wire (§8.5).
 *
 * The gate itself is `packages/core`'s and is tested there. What is tested here is the property
 * the MCP surface is responsible for and that nothing else in the repo checks: that an agent
 * calling an ordinary tool gets back something it can ACT on. A refusal that reads "conflict" or
 * even a bare "proposal_required" makes an agent retry, and every retry files a second proposal —
 * so an unclear message here fills a human's channel with duplicates of a request they simply
 * have not read yet.
 *
 * The same tools are called by a human principal in the same file, deliberately. "The gate is
 * keyed on the principal's kind, in the service layer, so every adapter inherits it" is only
 * demonstrated by the two calls being IDENTICAL and the outcomes differing.
 */
describe('destructive tools and the proposal gate', () => {
  let harness: McpHarness;
  let agent: Client;
  let human: Client;

  beforeAll(async () => {
    harness = await createMcpHarness();
  });

  afterAll(async () => {
    await harness.close();
  });

  beforeEach(async () => {
    await harness.reset();
    const dana = await ensurePrincipal(harness.db, {
      kind: 'human',
      handle: 'dana',
      displayName: 'Dana',
    });
    await seedStudioTree(harness.service, harness.nate, dana);
    agent = await harness.connectAs(harness.agent);
    human = await harness.connectAs(harness.nate);
  });

  it("turns an agent's archive into a proposal with a usable id, and changes nothing", async () => {
    const result = await agent.callTool({
      name: 'node_archive',
      arguments: { node: 'Game.Inventory.UI' },
    });

    expect(result.isError).toBe(true);
    const error = resultJson(result);
    expect(error.error).toBe('proposal_required');

    const details = error.details as Record<string, unknown>;
    expect(details.operation).toBe('archiveNode');
    expect(details.status).toBe('pending');
    expect(details.path).toBe('Game.Inventory.UI');
    expect(typeof details.proposalId).toBe('string');
    expect(typeof details.summary).toBe('string');

    // The message is the part an agent reads, and it has to answer "what now" without a second
    // call: nothing happened, here is the id, a human decides, do not retry.
    const message = String(error.message);
    expect(message).toContain('Nothing was changed');
    expect(message).toContain(String(details.proposalId));
    expect(message).toContain('Do not retry');
    expect(message).toContain('proposal_get');
    expect(message).toContain('proposal_withdraw');
    expect(message).toMatch(/only a human can approve/i);

    // Nothing was archived. The proposal outlived the transaction it prevented; the archive did
    // not survive it.
    const node = await harness.service.getNode(harness.nate, { path: 'Game.Inventory.UI' });
    expect(node.node.archivedAt).toBeNull();

    // And the id is usable: it is the id `proposal_get` takes.
    const fetched = resultJson(
      await agent.callTool({ name: 'proposal_get', arguments: { id: details.proposalId } }),
    );
    expect(fetched.id).toBe(details.proposalId);
    expect(fetched.status).toBe('pending');
    expect(fetched.operation).toBe('archiveNode');
    expect(fetched.params).toBeDefined();
  });

  it('executes the identical call directly for a human principal', async () => {
    const result = await human.callTool({
      name: 'node_archive',
      arguments: { node: 'Game.Inventory.UI' },
    });

    expect(result.isError).toBeFalsy();
    const archived = resultJson(result);
    expect(archived.path).toBe('Game.Inventory.UI');
    // Subtree-aware by default: UI plus its three children.
    expect(archived.archived).toBe(4);

    const node = await harness.service.getNode(harness.nate, { path: 'Game.Inventory.UI' });
    expect(node.node.archivedAt).not.toBeNull();

    // No proposal was written for the human's call. The gate is not a queue everybody goes
    // through; it is a branch a human never takes.
    const proposals = await harness.service.listProposals(harness.nate, { status: 'all' });
    expect(proposals).toHaveLength(0);
  });

  it('gates move, edge deletion, and the transition into a terminal state — and only those', async () => {
    const brief = resultJson(
      await agent.callTool({ name: 'node_brief', arguments: { node: 'Game.Inventory.UI' } }),
    );
    const blockers = brief.blockers as { edgeId: string }[];
    const edgeId = blockers[0]?.edgeId ?? '';
    expect(edgeId).not.toBe('');

    const gated = [
      { name: 'node_move', arguments: { node: 'Game.Inventory.Persistence', newParent: 'Tech' } },
      { name: 'edge_delete', arguments: { id: edgeId } },
      { name: 'node_set_state', arguments: { node: 'Game.Inventory.Persistence', state: 'done' } },
    ];
    for (const call of gated) {
      const result = await agent.callTool(call);
      expect(result.isError, `${call.name} should be gated`).toBe(true);
      expect(resultJson(result).error, `${call.name} should be gated`).toBe('proposal_required');
    }

    // The other half of the rule, and the reason the gate is worth having: ordinary work is not
    // gated. An agent that had to ask permission to pick up a task is an agent nobody switches on.
    const ungated = [
      {
        name: 'node_set_state',
        arguments: { node: 'Game.Inventory.Persistence', state: 'active' },
      },
      { name: 'node_update', arguments: { node: 'Game.Inventory.UI', progress: 70 } },
      {
        name: 'edge_create',
        arguments: {
          kind: 'relates-to',
          src: 'Game.Inventory.Persistence',
          dst: 'Tech.Pipeline.AssetImport',
        },
      },
      { name: 'node_create', arguments: { parent: 'Game.Inventory', title: 'Sync', kind: 'task' } },
    ];
    for (const call of ungated) {
      const result = await agent.callTool(call);
      expect(result.isError, `${call.name} should apply directly`).toBeFalsy();
    }
  });

  it('gates a terminal state reached through node_update, not just through node_set_state', async () => {
    // `patchNode` calls `setState`, which is why the gate lives in the operation function rather
    // than on the service method. A gate one level up would have let an agent close a task by
    // patching it. `node_update` does not expose `state` at all, so the closest an agent can come
    // is the service call the tool makes — asserted here directly, because the guarantee belongs
    // to the composite path and not to the tool schema that currently hides it.
    await expect(
      harness.service.patchNode(
        harness.agent,
        { path: 'Game.Inventory.Persistence' },
        { state: 'done', title: 'Persistence' },
      ),
    ).rejects.toMatchObject({ code: 'proposal_required' });

    const node = await harness.service.getNode(harness.nate, {
      path: 'Game.Inventory.Persistence',
    });
    expect(node.node.state).not.toBe('done');
  });

  it('announces the proposal in the target channel, where the agent can read the answer', async () => {
    const filed = resultJson(
      await agent.callTool({ name: 'node_archive', arguments: { node: 'Game.Inventory.UI' } }),
    );
    const proposalId = (filed.details as Record<string, unknown>).proposalId as string;

    // The announcement is a system message in the target node's channel — a human meets the
    // proposal where the conversation about that node already happens.
    const channel = resultJson(
      await agent.callTool({ name: 'messages_list', arguments: { node: 'Game.Inventory.UI' } }),
    );
    const messages = channel.messages as { class?: string; text: string }[];
    const announcement = messages.find((message) => message.class === 'system');
    expect(announcement).toBeDefined();
    expect(announcement?.text).toContain('inv-pm proposed');
    expect(announcement?.text).toContain('approve or reject');

    // A human answers in the same channel, and the agent reads it. An agent that cannot read the
    // channel cannot see the response to its own proposal.
    await human.callTool({
      name: 'message_post',
      arguments: { node: 'Game.Inventory.UI', text: 'Not yet — the slice ships Friday.' },
    });
    const after = resultJson(
      await agent.callTool({ name: 'messages_list', arguments: { node: 'Game.Inventory.UI' } }),
    );
    const texts = (after.messages as { text: string; author?: string }[]).map((m) => m.text);
    expect(texts.some((text) => text.includes('the slice ships Friday'))).toBe(true);

    // And the proposal is still pending, which is what "nothing happens until a human approves"
    // has to mean.
    expect(
      resultJson(await agent.callTool({ name: 'proposal_get', arguments: { id: proposalId } }))
        .status,
    ).toBe('pending');
  });

  it('lists pending proposals under a subtree, and narrows to its own', async () => {
    await agent.callTool({ name: 'node_archive', arguments: { node: 'Game.Inventory.UI' } });
    await agent.callTool({
      name: 'node_set_state',
      arguments: { node: 'Tech.Pipeline.AssetImport', state: 'done' },
    });

    const underGame = resultJson(
      await agent.callTool({ name: 'proposal_list', arguments: { node: 'Game' } }),
    );
    const proposals = underGame.proposals as Record<string, unknown>[];
    expect(proposals).toHaveLength(1);
    expect(proposals[0]?.target).toBe('Game.Inventory.UI');
    // Handles, not uuids: an agent writing prose about its own request can use one.
    expect(proposals[0]?.proposedBy).toBe('inv-pm');
    expect(proposals[0]?.summary).toBeTruthy();
    // The list form omits `params`; `proposal_get` carries them.
    expect(proposals[0]?.params).toBeUndefined();

    const everywhere = resultJson(
      await agent.callTool({ name: 'proposal_list', arguments: { mine: true } }),
    );
    expect((everywhere.proposals as unknown[]).length).toBe(2);

    // Defaults to pending, because "what is waiting on somebody" is the question anybody has.
    const decided = resultJson(
      await agent.callTool({ name: 'proposal_list', arguments: { status: 'rejected' } }),
    );
    expect(decided.proposals).toEqual([]);
  });

  it("lets an agent withdraw its own proposal, and refuses somebody else's", async () => {
    const mine = resultJson(
      await agent.callTool({ name: 'node_archive', arguments: { node: 'Game.Inventory.UI' } }),
    );
    const proposalId = (mine.details as Record<string, unknown>).proposalId as string;

    const withdrawn = resultJson(
      await agent.callTool({ name: 'proposal_withdraw', arguments: { id: proposalId } }),
    );
    expect(withdrawn.id).toBe(proposalId);
    expect(withdrawn.status).toBe('withdrawn');

    // It is gone from the pending list and cannot be withdrawn twice.
    expect(
      (
        resultJson(await agent.callTool({ name: 'proposal_list', arguments: {} }))
          .proposals as unknown[]
      ).length,
    ).toBe(0);
    const again = await agent.callTool({
      name: 'proposal_withdraw',
      arguments: { id: proposalId },
    });
    expect(again.isError).toBe(true);
    expect(resultJson(again).error).toBe('conflict');

    // Somebody else's is theirs to withdraw and a human's to reject.
    const other = await ensurePrincipal(harness.db, {
      kind: 'agent',
      handle: 'audio-pm',
      displayName: 'Audio PM',
    });
    const otherAgent = await harness.connectAs(other);
    const theirs = resultJson(
      await otherAgent.callTool({
        name: 'node_archive',
        arguments: { node: 'Game.Inventory.Persistence' },
      }),
    );
    const theirId = (theirs.details as Record<string, unknown>).proposalId as string;

    const refused = await agent.callTool({
      name: 'proposal_withdraw',
      arguments: { id: theirId },
    });
    expect(refused.isError).toBe(true);
    expect(resultJson(refused).error).toBe('forbidden');
    expect(String(resultJson(refused).message)).toContain('only its proposer');
  });

  it('exposes no way for an agent to approve or reject, and core refuses it regardless', async () => {
    // Two locks on the same door, and they are locks on different things. The first is that this
    // surface does not offer the capability at all — an agent never sees a tool it must be told
    // not to use.
    const tools = await agent.listTools();
    const names = tools.tools.map((tool) => tool.name);
    expect(names).not.toContain('proposal_approve');
    expect(names).not.toContain('proposal_reject');
    expect(names).toContain('proposal_withdraw');

    // The second is that the capability does not exist for an agent anywhere, through any
    // adapter. Omitting the tool is ergonomics; THIS is the enforcement.
    const filed = resultJson(
      await agent.callTool({ name: 'node_archive', arguments: { node: 'Game.Inventory.UI' } }),
    );
    const proposalId = (filed.details as Record<string, unknown>).proposalId as string;

    await expect(
      harness.service.approveProposal(harness.agent, { id: proposalId }),
    ).rejects.toThrow(/only a human may approve/);
    await expect(harness.service.rejectProposal(harness.agent, { id: proposalId })).rejects.toThrow(
      /only a human may reject/,
    );

    // A human can, and the proposal then applies through the ordinary service path with the
    // approver as the actor — which is what makes the agent's original call meaningful rather
    // than merely blocked.
    await harness.service.approveProposal(harness.nate, { id: proposalId, note: 'fine' });
    const applied = resultJson(
      await agent.callTool({ name: 'proposal_get', arguments: { id: proposalId } }),
    );
    expect(applied.status).toBe('applied');
    expect(applied.decidedBy).toBe('nate');
    expect(applied.decisionNote).toBe('fine');

    const node = await harness.service.getNode(harness.nate, { path: 'Game.Inventory.UI' });
    expect(node.node.archivedAt).not.toBeNull();
  });
});
