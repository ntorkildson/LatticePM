import { ensureFacetKey, expect, indexReady, test } from './fixtures.js';

/**
 * The two screenshots the workstream is judged on, taken from the same real stack as the
 * acceptance run rather than staged.
 *
 * They live under `docs/screenshots/` because a picture of the tree is documentation: it is the
 * fastest answer to "what does a collapsed branch tell you" and "what does a parse error look
 * like", and both of those are decisions this workstream made deliberately.
 */

const SHOTS = '../../docs/screenshots';

test('captures the tree view and the search palette', async ({ page, open, api }) => {
  const game = await api.nodes.create({ title: 'Game', slug: 'Game', kind: 'area' });
  const tech = await api.nodes.create({ title: 'Tech', slug: 'Tech', kind: 'area' });

  const branches: Record<string, string[]> = {
    Inventory: ['Grid', 'ItemCard', 'DragAndDrop'],
    Combat: ['HitReactions', 'Targeting'],
    Audio: ['Footsteps', 'AmbientBeds'],
  };

  const states = ['active', 'blocked', 'done', 'idea'];
  let stateIndex = 0;

  for (const [branch, children] of Object.entries(branches)) {
    const parent = await api.nodes.create({
      parent: { id: game.node.id },
      title: branch,
      slug: branch,
      kind: 'feature',
    });
    for (const child of children) {
      const node = await api.nodes.create({
        parent: { id: parent.node.id },
        title: child.replace(/([a-z])([A-Z])/g, '$1 $2'),
        slug: child,
        kind: 'task',
      });
      // `basic` names its states after the five categories, which is what makes it the sensible
      // default kind for a mixed tree — and gives the rollup bars something to say.
      await api.nodes.patch(node.node.id, { state: states[stateIndex % states.length]! });
      stateIndex += 1;
    }
  }

  for (const slug of ['BuildPipeline', 'Telemetry']) {
    await api.nodes.create({ parent: { id: tech.node.id }, title: slug, slug, kind: 'task' });
  }

  await open();
  await indexReady(page);

  // Open one branch so the shot shows both halves of the design: expanded rows with their state
  // colours, and collapsed siblings still reporting their rollup.
  await page
    .getByTestId('tree-row')
    .filter({ hasText: 'Game' })
    .first()
    .getByRole('button', { name: 'Expand' })
    .click();
  await expect(page.getByTestId('tree-row').filter({ hasText: 'Inventory' })).toBeVisible();
  await page
    .getByTestId('tree-row')
    .filter({ hasText: 'Inventory' })
    .first()
    .getByRole('button', { name: 'Expand' })
    .click();
  await expect(page.getByTestId('tree-row').filter({ hasText: 'Item Card' })).toBeVisible();

  await page.getByRole('link', { name: 'Grid', exact: true }).click();
  await expect(page.getByTestId('node-page')).toBeVisible();
  // Settle any in-flight fetch so nothing renders mid-transition.
  await page.waitForTimeout(400);

  await page.screenshot({ path: `${SHOTS}/tree.png`, fullPage: false });

  await page.getByTestId('open-palette').click();
  const input = page.getByTestId('search-input');
  await input.fill('/^Game\\.(Inv|Comb)/ colour:red');
  await expect(page.getByTestId('search-result').first()).toBeVisible();
  await expect(page.getByTestId('parse-error')).toBeVisible();
  await page.getByTestId('search-result').first().hover();
  await page.waitForTimeout(300);

  await page.screenshot({ path: `${SHOTS}/search-palette.png`, fullPage: false });
});

/**
 * The lens, in the two shapes worth documenting.
 *
 * A picture of a lens is the fastest answer to "why is this not just a saved search": the rows
 * are in four different branches on three different workflows, the counts above them are over the
 * whole match set, and the thing has a title, a path and a conversation tab. Two shots — flat and
 * grouped — because the grouped one is where the cross-discipline claim becomes visible.
 */
test('captures a lens, flat and grouped', async ({ page, open, api }) => {
  await ensureFacetKey(api, 'discipline', ['ui', 'art', 'audio', 'eng']);

  const areas: Record<string, [string, string][]> = {
    // area -> [branch slug, discipline]
    Design: [
      ['Inventory', 'ui'],
      ['Onboarding', 'ui'],
    ],
    Art: [
      ['HUD', 'ui'],
      ['Characters', 'art'],
    ],
    Engineering: [
      ['Frontend', 'ui'],
      ['Backend', 'eng'],
    ],
    Audio: [['Footsteps', 'audio']],
  };

  const leaves: [string, string, 'task' | 'doc' | 'bug', string][] = [
    ['Design.Inventory', 'Grid', 'task', 'active'],
    ['Design.Inventory', 'Spec', 'doc', 'locked'],
    ['Design.Onboarding', 'FirstRun', 'task', 'blocked'],
    ['Art.HUD', 'IconSet', 'task', 'blocked'],
    ['Art.HUD', 'Minimap', 'task', 'active'],
    ['Art.Characters', 'Hero', 'task', 'active'],
    ['Engineering.Frontend', 'Widgets', 'bug', 'merged'],
    ['Engineering.Frontend', 'Router', 'bug', 'in_progress'],
    ['Engineering.Backend', 'Jobs', 'bug', 'todo'],
    ['Audio.Footsteps', 'Mixing', 'task', 'active'],
  ];

  for (const [area, branches] of Object.entries(areas)) {
    const root = await api.nodes.create({ title: area, slug: area, kind: 'area' });
    for (const [slug, discipline] of branches) {
      const branch = await api.nodes.create({
        parent: { id: root.node.id },
        title: slug.replace(/([a-z])([A-Z])/g, '$1 $2'),
        slug,
        kind: 'feature',
      });
      await api.facets.set(branch.node.id, { key: 'discipline', value: discipline });
    }
  }
  await api.nodes.create({ title: 'Lens', slug: 'Lens', kind: 'area' });

  for (const [parent, slug, kind, state] of leaves) {
    const created = await api.nodes.create({
      parent: { path: parent },
      title: slug.replace(/([a-z])([A-Z])/g, '$1 $2'),
      slug,
      kind,
    });
    await api.nodes.patch(created.node.id, { state });
  }

  // One typed edge, so a result row shows a blocker with its direction.
  await api.edges.create({
    kind: 'blocks',
    src: { path: 'Art.HUD.IconSet' },
    dst: { path: 'Design.Inventory.Grid' },
  });

  const lens = await api.lenses.create({
    parent: { path: 'Lens' },
    title: 'UI, everywhere',
    query: 'facet:discipline=ui',
    pinned: true,
  });

  await open(`/n/${lens.lens.node.id}`);
  await expect(page.getByTestId('lens-view')).toBeVisible();
  await expect(page.getByTestId('lens-row').first()).toBeVisible();
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${SHOTS}/lens.png`, fullPage: false });

  await page.getByTestId('lens-group-by').selectOption('path:1');
  await expect(page.getByTestId('lens-group').first()).toBeVisible();
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${SHOTS}/lens-grouped.png`, fullPage: false });

  // And the moment before either of those exists: a query that has just turned out to be worth
  // keeping, one keystroke from becoming a node.
  await indexReady(page);
  await page.getByTestId('open-palette').click();
  await page.getByTestId('search-input').fill('is:blocked facet:discipline=ui');
  await expect(page.getByTestId('search-result').first()).toBeVisible();
  await page.getByTestId('save-as-lens').click();
  await page.getByTestId('lens-title-input').fill('UI, blocked');
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${SHOTS}/lens-save.png`, fullPage: false });
});
