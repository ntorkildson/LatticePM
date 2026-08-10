import { expect, indexReady, test } from './fixtures.js';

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
