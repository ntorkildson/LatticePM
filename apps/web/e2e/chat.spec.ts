import type { LatticeClient } from '@lattice/sdk';
import { ACCOUNT, expect, indexReady, resetAccounts, test } from './fixtures.js';
import { API_URL } from '../playwright.config.js';

/**
 * The Milestone 2 acceptance criteria, driven through the browser.
 *
 * Same posture as `acceptance.spec.ts`: real Chromium, real bundle, real Fastify, real Postgres,
 * and the database consulted directly whenever the claim is about a row. Nothing here is faked,
 * and — unlike the M1 specs before this milestone — nothing here runs with authentication off.
 * The server is in `token` mode and every one of these tests arrives through the sign-in form.
 *
 * What these five cover, and why each one is a seam rather than a unit:
 *
 *   1. first-run registration and sign-in — the state every fresh install is in, and the only
 *      path that mints an admin without an invite
 *   2. posting, with a `#path` that becomes a link and one that stays text
 *   3. the mention arriving on the node it named, from a channel the reader was not looking at
 *   4. promoting a Decision, and its arrival in the brief an agent reads
 *   5. the descendant digest, and the fact that it never merges into a parent's own channel
 */

/** Game / Combat / HUD and Game / Inventory / UI — two branches, so a mention crosses one. */
async function seedTree(api: LatticeClient): Promise<Record<string, string>> {
  const ids: Record<string, string> = {};
  const game = await api.nodes.create({ title: 'Game', slug: 'Game', kind: 'area' });
  ids['Game'] = game.node.id;

  for (const [branch, leaf] of [
    ['Combat', 'HUD'],
    ['Inventory', 'UI'],
  ] as const) {
    const parent = await api.nodes.create({
      parent: { id: game.node.id },
      title: branch,
      slug: branch,
      kind: 'feature',
    });
    ids[`Game.${branch}`] = parent.node.id;
    const child = await api.nodes.create({
      parent: { id: parent.node.id },
      title: `${branch} ${leaf}`,
      slug: leaf,
      kind: 'task',
    });
    ids[`Game.${branch}.${leaf}`] = child.node.id;
  }
  return ids;
}

test.describe('M2 acceptance', () => {
  test('the first registration claims the instance as its admin, and the password works afterwards', async ({
    page,
    db,
  }) => {
    // This is the one spec that needs an instance nobody has ever registered against, so it makes
    // one. It registers ACCOUNT on its way through, which is what leaves the rest of the suite
    // with the admin it expects however the files happen to be ordered.
    await resetAccounts(db);

    await page.addInitScript(
      ([apiUrl]) => {
        window.localStorage.setItem('lattice.apiUrl', apiUrl!);
        window.localStorage.removeItem('lattice.devMode');
        window.localStorage.removeItem('lattice.tree.expanded');
      },
      [API_URL],
    );
    await page.goto('/#/');

    // The first-run case says itself, on screen, before anything is typed: there is nothing to
    // sign in to, so the sign-in tab is refused and registration is the default.
    await expect(page.getByTestId('first-run')).toBeVisible();
    await expect(page.getByTestId('tab-signin')).toBeDisabled();
    // No invite field: the first account is the one account that needs none.
    await expect(page.getByTestId('invite-input')).toHaveCount(0);

    await page.getByTestId('handle-input').fill(ACCOUNT.handle);
    await page.getByTestId('display-name-input').fill(ACCOUNT.displayName);
    await page.getByTestId('password-input').fill(ACCOUNT.password);
    await page.getByTestId('auth-submit').click();

    // Through the gate and into the app, as an admin.
    await expect(page.getByTestId('connection-badge')).toBeVisible();
    await expect(page.getByTestId('identity')).toContainText(ACCOUNT.handle);
    await expect(page.getByTestId('identity')).toContainText('admin');

    // The claims the UI cannot be trusted to answer: exactly one account, it is the admin, it
    // holds the instance claim, and its password is stored as a salted hash rather than as text.
    const people = await db.query<{ handle: string; role: string }>(
      'SELECT handle, role FROM principal',
    );
    expect(people.rows).toEqual([{ handle: ACCOUNT.handle, role: 'admin' }]);

    const claim = await db.query<{ handle: string }>(
      'SELECT p.handle FROM instance_claim c JOIN principal p ON p.id = c.claimed_by',
    );
    expect(claim.rows.map((row) => row.handle)).toEqual([ACCOUNT.handle]);

    const credential = await db.query<{ algorithm: string; hash: string; salt: string }>(
      'SELECT algorithm, hash, salt FROM principal_credential',
    );
    expect(credential.rows).toHaveLength(1);
    expect(credential.rows[0]!.algorithm).toBe('scrypt');
    expect(credential.rows[0]!.hash).not.toContain(ACCOUNT.password);
    expect(credential.rows[0]!.salt).not.toBe('');

    // Sign out, and the session really ends: the gate comes back rather than the app staying up
    // on a cookie the server no longer honours.
    await page.getByTestId('identity').click();
    await page.getByTestId('sign-out').click();
    await expect(page.getByTestId('sign-in')).toBeVisible();

    // And the password gets back in — the half of the door registration did not exercise.
    await page.getByTestId('tab-signin').click();
    await page.getByTestId('handle-input').fill(ACCOUNT.handle);
    await page.getByTestId('password-input').fill(ACCOUNT.password);
    await page.getByTestId('auth-submit').click();
    await expect(page.getByTestId('connection-badge')).toBeVisible();
    await expect(page.getByTestId('identity')).toContainText(ACCOUNT.handle);
  });

  test('a posted message keeps a real #path as a link and a fictional one as text', async ({
    page,
    open,
    api,
    db,
  }) => {
    await seedTree(api);
    await open('/n/Game.Combat.HUD');
    await indexReady(page);

    const composer = page.getByTestId('composer-input');

    // The `#` menu is served from the corpus this browser already holds — no request per
    // keystroke — and it is the affordance that makes a mention typo unlikely in the first place.
    await composer.fill('the ammo readout is blocked on #Game.Inventory.U');
    await expect(page.getByTestId('mention-menu')).toBeVisible();
    await page
      .getByTestId('mention-option')
      .filter({ hasText: 'Game.Inventory.UI' })
      .first()
      .click();
    await expect(composer).toHaveValue(/#Game\.Inventory\.UI/);

    // One mention that resolves and one that cannot. Both are stored; only one is a link.
    await composer.press('End');
    await composer.pressSequentially('and #Game.Nowhere does not exist');
    await composer.press('Enter');

    const message = page.getByTestId('message').first();
    await expect(message).toContainText('the ammo readout is blocked');

    const link = message.getByTestId('mention-link');
    await expect(link).toHaveAttribute('data-path', 'Game.Inventory.UI');
    await expect(message.getByTestId('mention-unresolved')).toContainText('#Game.Nowhere');

    // The row behind the link. A reference is bidirectional and is derived from the body — a
    // client cannot supply one — so this is the claim worth checking in Postgres.
    const references = await db.query<{ ref_text: string; source: string; target: string }>(
      `SELECT r.ref_text, s.path::text AS source, t.path::text AS target
         FROM message_reference r
         JOIN node s ON s.id = r.source_channel_id
         JOIN node t ON t.id = r.target_node_id`,
    );
    expect(references.rows).toEqual([
      { ref_text: '#Game.Inventory.UI', source: 'Game.Combat.HUD', target: 'Game.Inventory.UI' },
    ]);

    // And it navigates. A mention is worth nothing if it does not take you there.
    await link.click();
    // The breadcrumb is slugs — the path — and the title field is the prose name.
    await expect(page.getByTestId('breadcrumb')).toContainText('Game');
    await expect(page.getByTestId('breadcrumb')).toContainText('Inventory');
    await expect(page.getByTestId('node-title')).toHaveValue('Inventory UI');
  });

  test('a mention arrives on the node it named, in a channel nobody was looking at', async ({
    page,
    open,
    api,
  }) => {
    await seedTree(api);

    await api.chat.post({
      channel: 'Game.Combat.HUD',
      body: [
        {
          type: 'text',
          spans: [{ text: 'blocked on #Game.Inventory.UI until the grid lands' }],
        },
      ],
    });

    // Read from the OTHER end: the mentioned node, whose own channel is empty.
    await open('/n/Game.Inventory.UI/mentions');

    const inbound = page.getByTestId('inbound-reference');
    await expect(inbound).toHaveCount(1);
    await expect(inbound).toHaveAttribute('data-source-path', 'Game.Combat.HUD');
    await expect(inbound).toContainText('blocked on #Game.Inventory.UI');

    // The mention did not put a message in this node's channel. Nothing is ever copied.
    await page.getByTestId('tab-channel').click();
    await expect(page.getByTestId('channel-empty')).toBeVisible();
  });

  test('promoting a message to a Decision pins it and puts it in the node’s brief', async ({
    page,
    open,
    api,
  }) => {
    await seedTree(api);
    const posted = await api.chat.post({
      channel: 'Game.Combat.HUD',
      body: [{ type: 'text', spans: [{ text: 'ammo readout goes bottom-right' }] }],
    });

    await open('/n/Game.Combat.HUD');

    const message = page.getByTestId('message').filter({ hasText: 'ammo readout' }).first();
    await expect(message).toHaveAttribute('data-decision', 'false');

    // The affordances appear on hover, which is what keeps a dense list readable.
    await message.hover();
    await message.getByTestId('decide').click();

    await expect(message.getByTestId('decision-badge')).toBeVisible();
    await expect(message).toHaveAttribute('data-decision', 'true');

    // The pinned strip above the conversation — the whole point of promoting one.
    const pinned = page.getByTestId('pinned-decision');
    await expect(pinned).toHaveCount(1);
    await expect(pinned).toContainText('ammo readout goes bottom-right');
    await expect(pinned).toHaveAttribute('data-message-id', posted.message.id);

    // And it reaches the brief, which is what an agent orienting on this node actually reads.
    // A Decision that is only visible in the UI has not been recorded, it has been decorated.
    const brief = await api.nodes.brief('Game.Combat.HUD');
    expect(brief.decisions.map((decision) => decision.messageId)).toEqual([posted.message.id]);
    expect(brief.decisions[0]!.excerpt).toContain('ammo readout goes bottom-right');
  });

  test('the digest reads below a node and never merges into that node’s own channel', async ({
    page,
    open,
    api,
  }) => {
    await seedTree(api);
    await api.chat.post({
      channel: 'Game.Combat.HUD',
      body: [{ type: 'text', spans: [{ text: 'targeting reticle needs a pass' }] }],
    });

    await open('/n/Game/digest');

    // Off by default, and the view says so while still showing what it would show. Descendant
    // activity is opt-in; a parent that mirrors everything said beneath it is a parent nobody
    // reads.
    await expect(page.getByTestId('digest-off')).toBeVisible();

    const entry = page.getByTestId('digest-entry');
    await expect(entry).toHaveCount(1);
    await expect(entry).toHaveAttribute('data-channel-path', 'Game.Combat.HUD');
    await expect(entry).toContainText('targeting reticle needs a pass');

    // `click` and then assert, rather than `check`: the control is a React controlled input whose
    // optimistic update lands on the next render, and `check` asserts the DOM state the instant
    // the click returns rather than retrying. That is a property of the assertion, not of the
    // toggle — the state does change, one frame later.
    await page.getByTestId('digest-toggle').click();
    await expect(page.getByTestId('digest-toggle')).toBeChecked();
    await expect(page.getByTestId('digest-off')).toHaveCount(0);

    // The claim the whole design rests on: `Game`'s own channel is still `Game`'s own channel,
    // digest on or off. The rollup is a read, never a copy.
    await page.getByTestId('tab-channel').click();
    await expect(page.getByTestId('channel-empty')).toBeVisible();

    const settings = await api.chat.channelSettings('Game');
    expect(settings.digestDescendants).toBe(true);
    const own = await api.chat.messages('Game', { limit: 10 });
    expect(own.messages).toEqual([]);
  });
});
