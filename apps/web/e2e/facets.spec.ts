import { ensureFacetKey, expect, test } from './fixtures.js';

/**
 * Facet inheritance, as a person sees it.
 *
 * The resolution itself is proved in `packages/core/test/facets.test.ts` against the trigger that
 * computes it. What only a browser can prove is the thing M4's phase A left for the UI: that the
 * three populations are DISTINGUISHABLE — what this node asserts, what it was handed, and what it
 * refuses — and that the affordances follow the distinction.
 *
 * The one that would be a real bug is the last: an × on an inherited chip either does nothing, or
 * untags an entire subtree from a panel that claims to be about one node. So the assertion is not
 * "the chip looks different", it is "there is no remove button on it, and there is a link to the
 * ancestor that decided it instead".
 */

const KEY = 'discipline';

test.describe('facets on the node page', () => {
  test('distinguishes authored, inherited and negated, and only offers × on what was set here', async ({
    page,
    open,
    api,
  }) => {
    await ensureFacetKey(api, KEY, ['ui', 'art']);

    // area(+ui) → feature → task(+art). The task inherits `ui` from two levels up and authors
    // `art` itself, which is the pair the panel has to tell apart.
    const area = await api.nodes.create({ title: 'Design', slug: 'Design', kind: 'area' });
    const feature = await api.nodes.create({
      parent: { id: area.node.id },
      title: 'Inventory',
      slug: 'Inventory',
      kind: 'feature',
    });
    const task = await api.nodes.create({
      parent: { id: feature.node.id },
      title: 'Grid',
      slug: 'Grid',
      kind: 'task',
    });
    await api.facets.set(area.node.id, { key: KEY, value: 'ui' });
    await api.facets.set(task.node.id, { key: KEY, value: 'art' });

    await open(`/n/${task.node.id}`);
    const panel = page.getByTestId('facet-panel');
    await expect(panel).toBeVisible();

    const authored = panel.getByTestId('facet-chip').filter({ hasText: `${KEY}:art` });
    const inherited = panel.getByTestId('facet-chip').filter({ hasText: `${KEY}:ui` });

    await expect(authored).toHaveAttribute('data-origin', 'authored');
    await expect(inherited).toHaveAttribute('data-origin', 'inherited');

    // Removable here, because there is a row on this node to remove.
    await expect(authored.getByRole('button', { name: `Remove ${KEY}:art` })).toBeVisible();
    // Not removable there, because there is not — and the chip points at the ancestor that did
    // decide it, so "why does this say ui?" is one click away rather than a mystery.
    await expect(inherited.getByRole('button')).toHaveCount(0);
    await expect(inherited.getByRole('link')).toHaveAttribute('href', `#/n/${area.node.id}`);

    await inherited.getByRole('link').click();
    await expect(page.getByTestId('breadcrumb')).toContainText('Design');
    await expect(page.getByTestId('facet-chip').filter({ hasText: `${KEY}:ui` })).toHaveAttribute(
      'data-origin',
      'authored',
    );
  });

  test('a facet set on an ancestor reaches an open descendant over the socket', async ({
    page,
    open,
    api,
  }) => {
    await ensureFacetKey(api, KEY, ['ui', 'art']);

    const area = await api.nodes.create({ title: 'Art', slug: 'Art', kind: 'area' });
    const task = await api.nodes.create({
      parent: { id: area.node.id },
      title: 'Icons',
      slug: 'Icons',
      kind: 'task',
    });

    await open(`/n/${task.node.id}`);
    await expect(page.getByTestId('connection-badge')).toHaveAttribute('data-status', 'live');
    await expect(page.getByTestId('facet-chip')).toHaveCount(0);

    // The tag is applied two levels away and names only the ancestor. The descendant's resolved
    // set changed with it, and the search index this browser holds has to agree — which is what
    // the subtree delta fan-out in the corpus projection exists for.
    await api.facets.set(area.node.id, { key: KEY, value: 'art' });

    const chip = page.getByTestId('facet-chip').filter({ hasText: `${KEY}:art` });
    await expect(chip).toHaveAttribute('data-origin', 'inherited');

    // And `facet:` in the palette finds this node by a tag nobody put on it.
    await page.getByTestId('open-palette').click();
    await page.getByTestId('search-input').fill(`facet:${KEY}=art`);
    await expect(page.getByTestId('search-result').filter({ hasText: 'Art.Icons' })).toHaveCount(1);
  });

  test('a negation opts one subtree out, and reads as an exception rather than a tag', async ({
    page,
    open,
    api,
  }) => {
    await ensureFacetKey(api, KEY, ['ui', 'art']);

    const area = await api.nodes.create({
      title: 'Engineering',
      slug: 'Engineering',
      kind: 'area',
    });
    const feature = await api.nodes.create({
      parent: { id: area.node.id },
      title: 'Backend',
      slug: 'Backend',
      kind: 'feature',
    });
    const leaf = await api.nodes.create({
      parent: { id: feature.node.id },
      title: 'Jobs',
      slug: 'Jobs',
      kind: 'task',
    });

    await api.facets.set(area.node.id, { key: KEY, value: 'ui' });
    // The way to opt out is an authored row of its own, not a delete on somebody else's node.
    await api.facets.set(feature.node.id, { key: KEY, value: 'ui', negated: true });

    await open(`/n/${feature.node.id}`);
    const negated = page.getByTestId('facet-chip').filter({ hasText: `${KEY}:ui` });
    await expect(negated).toHaveAttribute('data-origin', 'negated');
    // Struck out and removable, because it IS a row on this node.
    await expect(negated.getByRole('button', { name: `Remove ${KEY}:ui` })).toBeVisible();

    // Total downward: the leaf below it does not carry the value at all.
    await open(`/n/${leaf.node.id}`);
    await expect(page.getByTestId('facet-panel')).toContainText('None');
  });
});
