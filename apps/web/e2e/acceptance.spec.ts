import { expect, indexReady, loadId, test } from './fixtures.js';

/**
 * The Milestone 1 acceptance criteria, driven through the browser.
 *
 * Each of these is a claim about a seam between three or four systems — React, the SDK, Fastify,
 * Postgres, and a WebSocket — and every one of them would pass against a mock while the product
 * was broken. So nothing here is faked: a real Chromium against a real bundle against a real
 * server against a real database, with the database consulted directly whenever the claim is
 * about a row.
 */

test.describe('M1 acceptance', () => {
  test('creating a node in the UI writes its channel row and appears in the tree without a reload', async ({
    page,
    open,
    db,
  }) => {
    await open();

    // Empty tree: no migration creates a root, so this is the real first-run experience.
    await page.getByRole('button', { name: 'Create the first root' }).click();
    await page.getByLabel('New node title').fill('Game');
    await page.getByRole('button', { name: 'Create', exact: true }).click();

    const gameRow = page.getByTestId('tree-row').filter({ hasText: 'Game' }).first();
    await expect(gameRow).toBeVisible();

    const before = await loadId(page);

    // A child, created from the row's own action, with no navigation in between.
    await gameRow.hover();
    await gameRow.getByRole('button', { name: 'Add child' }).click();
    await page.getByLabel('New node title').fill('Inventory');
    await page.getByRole('button', { name: 'Create', exact: true }).click();

    await expect(page.getByTestId('tree-row').filter({ hasText: 'Inventory' })).toBeVisible();
    expect(await loadId(page)).toBe(before);

    // The claim the API cannot be trusted to answer: the channel exists, in the same transaction,
    // with the same id as the node.
    const rows = await db.query<{ id: string; path: string; channel_id: string | null }>(
      `SELECT n.id, n.path::text AS path, c.id AS channel_id
         FROM node n LEFT JOIN channel c ON c.id = n.id
        ORDER BY n.path`,
    );
    expect(rows.rows.map((row) => row.path)).toEqual(['Game', 'Game.Inventory']);
    for (const row of rows.rows) {
      expect(row.channel_id).toBe(row.id);
    }
  });

  test('renaming a node rewrites every descendant path and the old path still resolves', async ({
    page,
    open,
    api,
    db,
  }) => {
    const game = await api.nodes.create({ title: 'Game', slug: 'Game', kind: 'area' });
    const inventory = await api.nodes.create({
      parent: { id: game.node.id },
      title: 'Inventory',
      slug: 'Inventory',
      kind: 'feature',
    });
    const ui = await api.nodes.create({
      parent: { id: inventory.node.id },
      title: 'UI',
      slug: 'UI',
      kind: 'task',
    });
    await api.nodes.create({
      parent: { id: ui.node.id },
      title: 'Grid',
      slug: 'Grid',
      kind: 'task',
    });

    await open(`/n/${inventory.node.id}`);

    // The slug is the path segment, and changing it is a move — which is exactly what is being
    // tested. The title field alongside it deliberately does not do this.
    const slug = page.getByTestId('node-slug');
    await expect(slug).toHaveValue('Inventory');
    await slug.fill('Loadout');
    await slug.press('Enter');

    await expect(page.getByTestId('breadcrumb')).toContainText('Loadout');

    const paths = await db.query<{ path: string }>(
      `SELECT path::text AS path FROM node ORDER BY path`,
    );
    expect(paths.rows.map((row) => row.path)).toEqual([
      'Game',
      'Game.Loadout',
      'Game.Loadout.UI',
      'Game.Loadout.UI.Grid',
    ]);

    // Every pre-rename path still resolves, to the same identity, through the alias.
    const oldDeep = await api.nodes.getByPath('Game.Inventory.UI.Grid');
    expect(oldDeep.viaAlias).toBe(true);
    expect(oldDeep.node.path).toBe('Game.Loadout.UI.Grid');
    expect(oldDeep.requestedPath).toBe('Game.Inventory.UI.Grid');

    const oldSelf = await api.nodes.getByPath('Game.Inventory');
    expect(oldSelf.node.id).toBe(inventory.node.id);
  });

  test('typing in the search box returns node hits instantly, regex included', async ({
    page,
    open,
    api,
  }) => {
    const root = await api.nodes.create({ title: 'Game', slug: 'Game', kind: 'area' });
    for (const [slug, title] of [
      ['Inventory', 'Inventory'],
      ['Combat', 'Combat'],
      ['Audio', 'Audio'],
    ] as const) {
      const branch = await api.nodes.create({
        parent: { id: root.node.id },
        title,
        slug,
        kind: 'feature',
      });
      await api.nodes.create({
        parent: { id: branch.node.id },
        title: `${title} UI`,
        slug: 'UI',
        kind: 'task',
      });
    }
    await api.nodes.create({
      parent: { id: root.node.id },
      title: 'FX_HUD_014',
      slug: 'FX_HUD_014',
      kind: 'task',
    });

    await open();
    await indexReady(page);

    await page.getByTestId('open-palette').click();
    const input = page.getByTestId('search-input');

    // One keystroke. No debounce, no request — a substring match over the local corpus.
    await input.press('i');
    await expect(page.getByTestId('search-result').first()).toBeVisible();
    await expect(page.getByTestId('search-result')).not.toHaveCount(0);

    await input.fill('inven');
    await expect(page.getByTestId('search-result').first()).toContainText('Inventory');

    // A real JavaScript regular expression, not a translation onto POSIX.
    await input.fill('/FX_[A-Z]{2,}_\\d{3}/');
    await expect(page.getByTestId('search-result')).toHaveCount(1);
    await expect(page.getByTestId('search-result').first()).toContainText('FX_HUD_014');

    // A structural filter, and then a broken one: the bad token is underlined and the rest of the
    // query still runs, rather than the list going blank.
    await input.fill('path:Game.*.UI');
    await expect(page.getByTestId('search-result')).toHaveCount(3);

    await input.fill('inven colour:red');
    await expect(page.getByTestId('parse-error')).toBeVisible();
    await expect(page.getByTestId('error-span')).toBeVisible();
    await expect(page.getByTestId('search-result').first()).toContainText('Inventory');

    // Enter jumps to the top hit.
    await input.fill('inven');
    await input.press('Enter');
    await expect(page.getByTestId('node-page')).toBeVisible();
    await expect(page.getByTestId('breadcrumb')).toContainText('Inventory');
  });

  test('a change made through the API appears in the open UI over the socket, with no reload', async ({
    page,
    open,
    api,
  }) => {
    const root = await api.nodes.create({ title: 'Game', slug: 'Game', kind: 'area' });
    const inventory = await api.nodes.create({
      parent: { id: root.node.id },
      title: 'Inventory',
      slug: 'Inventory',
      kind: 'feature',
    });

    await open(`/n/${inventory.node.id}`);
    await expect(page.getByTestId('connection-badge')).toHaveAttribute('data-status', 'live');
    await indexReady(page);

    const before = await loadId(page);

    // Somebody else — an agent over MCP, a script, another browser — renames it.
    await api.nodes.patch(inventory.node.id, { title: 'Loadout system' });

    // The node page follows the socket…
    await expect(page.getByTestId('node-title')).toHaveValue('Loadout system');
    // …and so does the tree, which has revealed the selected node by expanding its ancestors.
    await expect(page.getByTestId('tree-row').filter({ hasText: 'Loadout system' })).toBeVisible();

    // And a brand new node arrives in the tree, unprompted.
    await api.nodes.create({
      parent: { id: root.node.id },
      title: 'Audio',
      slug: 'Audio',
      kind: 'feature',
    });
    await expect(page.getByTestId('tree-row').filter({ hasText: 'Audio' })).toBeVisible();

    // The corpus behind the search box followed the same socket, with no refetch of its own.
    await page.getByTestId('open-palette').click();
    await page.getByTestId('search-input').fill('audio');
    await expect(page.getByTestId('search-result').first()).toContainText('Audio');

    expect(await loadId(page)).toBe(before);
  });
});
