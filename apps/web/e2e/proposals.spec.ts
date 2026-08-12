import type { Client } from 'pg';
import { LatticeClient, proposalFromError } from '@lattice/sdk';
import { API_URL } from '../playwright.config.js';
import { expect, loadId, test } from './fixtures.js';

/**
 * The §8.5 gate, end to end, with an actual agent on one side and a browser on the other.
 *
 * This is the one claim in the milestone that cannot be proved anywhere else: an agent's
 * destructive call is refused and becomes a row, a human sees that row in a browser they did not
 * reload, approves it, and the thing the agent asked for happens — attributed to the human, with
 * the agent recorded as whose idea it was. Every seam between those is real here: the service
 * gate, the HTTP 409, the socket, React Query's cache, and Postgres.
 *
 * The agent principal is inserted directly. There is no API that creates one — `register` makes
 * humans and nothing else mints a principal of another `kind` — so a fixture that went through
 * the API could not set this scene at all. Its TOKEN is minted through the real endpoint, by an
 * admin naming `principalId`, because that half is a product path.
 */

const AGENT_HANDLE = 'mcp-agent';

/**
 * An SDK client authenticated as an agent.
 *
 * `principal` survives the fixture's truncation (see the header of `fixtures.ts`), so the insert
 * is idempotent on the handle and the token is minted fresh per test.
 */
async function agentClient(
  db: Client,
  api: LatticeClient,
): Promise<{ client: LatticeClient; id: string }> {
  const inserted = await db.query<{ id: string }>(
    `INSERT INTO principal (kind, handle, display_name, role)
          VALUES ('agent', $1, 'MCP agent', 'member')
     ON CONFLICT (handle) DO UPDATE SET display_name = EXCLUDED.display_name
       RETURNING id`,
    [AGENT_HANDLE],
  );
  const id = inserted.rows[0]!.id;
  const minted = await api.tokens.create({ name: `e2e ${Date.now()}`, principalId: id });
  return {
    client: new LatticeClient({ baseUrl: API_URL, token: minted.token, cookies: false }),
    id,
  };
}

test.describe('the proposal gate', () => {
  test('an agent’s archive stops at a proposal, and a human approves it in the browser', async ({
    page,
    open,
    api,
    db,
  }) => {
    const game = await api.nodes.create({ title: 'Game', slug: 'Game', kind: 'area' });
    const audio = await api.nodes.create({
      parent: { id: game.node.id },
      title: 'Audio',
      slug: 'Audio',
      kind: 'feature',
    });
    await api.nodes.create({
      parent: { id: audio.node.id },
      title: 'Footsteps',
      slug: 'Footsteps',
      kind: 'task',
    });

    const agent = await agentClient(db, api);

    // The agent asks. The call does not succeed and does not merely fail: it comes back carrying
    // the proposal a human is now going to read.
    const refusal = await agent.client.nodes
      .archive(audio.node.id, { includeDescendants: true })
      .then(() => null)
      .catch((error: unknown) => error);
    const proposal = proposalFromError(refusal);
    expect(proposal, 'the archive should have become a proposal').not.toBeNull();
    expect(proposal!.summary).toContain('Game.Audio');

    // Nothing has been archived. The gate is in the service, so this is a claim about rows.
    const before = await db.query<{ archived: number }>(
      `SELECT count(*)::int AS archived FROM node WHERE archived_at IS NOT NULL`,
    );
    expect(before.rows[0]!.archived).toBe(0);

    await open(`/n/${audio.node.id}`);

    const panel = page.getByTestId('proposal-panel');
    await expect(panel).toBeVisible();
    await expect(panel).toContainText("archive 'Game.Audio' and everything beneath it");
    await expect(panel).toContainText(AGENT_HANDLE);

    await panel.getByLabel('Decision note').fill('yes — the pass shipped');
    await panel.getByTestId('proposal-approve').click();

    // The panel empties, because the proposal is no longer pending.
    await expect(page.getByTestId('proposal')).toHaveCount(0);

    // What the API cannot be trusted to answer about itself: the row, the note, who decided, and
    // that the operation the agent asked for actually ran — over the whole subtree.
    await expect
      .poll(
        async () =>
          (await db.query<{ status: string }>(`SELECT status FROM proposal LIMIT 1`)).rows[0]
            ?.status,
        { timeout: 10_000 },
      )
      .toBe('applied');

    const row = await db.query<{
      decision_note: string;
      applied_at: string | null;
      decider: string;
      proposer: string;
    }>(
      `SELECT p.decision_note, p.applied_at, d.handle AS decider, a.handle AS proposer
         FROM proposal p
         JOIN principal d ON d.id = p.decided_by
         JOIN principal a ON a.id = p.proposed_by`,
    );
    expect(row.rows[0]!.decision_note).toBe('yes — the pass shipped');
    expect(row.rows[0]!.applied_at).not.toBeNull();
    // The human decided; the agent asked. Both names, which is the point of the event pair.
    expect(row.rows[0]!.decider).toBe('nate');
    expect(row.rows[0]!.proposer).toBe(AGENT_HANDLE);

    const archived = await db.query<{ path: string }>(
      `SELECT path::text AS path FROM node WHERE archived_at IS NOT NULL ORDER BY path`,
    );
    expect(archived.rows.map((entry) => entry.path)).toEqual([
      'Game.Audio',
      'Game.Audio.Footsteps',
    ]);
  });

  test('a proposal raised elsewhere reaches an open browser without a reload', async ({
    page,
    open,
    api,
    db,
  }) => {
    const game = await api.nodes.create({ title: 'Game', slug: 'Game', kind: 'area' });
    const audio = await api.nodes.create({
      parent: { id: game.node.id },
      title: 'Audio',
      slug: 'Audio',
      kind: 'feature',
    });

    await open('/');
    await expect(page.getByTestId('tree-row').first()).toBeVisible();
    const sentinel = await loadId(page);

    const agent = await agentClient(db, api);
    await agent.client.nodes
      .archive(audio.node.id, { includeDescendants: true })
      .catch(() => undefined);

    // The toast says what is waiting and where, from the event's own payload.
    await expect(page.getByTestId('toast')).toContainText('Waiting on you');
    // And the spine of the product carries it: `Game` is collapsed, and the badge on it is how
    // anybody finds a decision that is not on the screen they happen to be looking at.
    const root = page.getByTestId('tree-row').filter({ hasText: 'Game' }).first();
    await expect(root.getByTestId('row-proposals-below')).toBeVisible();

    expect(await loadId(page), 'nothing reloaded; this arrived on the socket').toBe(sentinel);

    // The toast is not just a notice: it takes you to the decision. And a picture of what that
    // lands on, for the same reason the other two shots exist — "what does a human actually see
    // when an agent is waiting on them" is the question this milestone answers.
    await page.getByTestId('toast').getByRole('button', { name: 'Open' }).click();
    await expect(page.getByTestId('proposal-panel')).toBeVisible();
    // Revealing the selection opens the branch, so the count moves onto the row it belongs to.
    await expect(
      page
        .getByTestId('tree-row')
        .filter({ hasText: 'Audio' })
        .first()
        .getByTestId('row-proposals'),
    ).toBeVisible();
    await page.waitForTimeout(400);
    await page.screenshot({ path: '../../docs/screenshots/proposal.png', fullPage: false });
  });
});
