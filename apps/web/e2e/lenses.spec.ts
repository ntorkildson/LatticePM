import { ensureFacetKey, expect, indexReady, test } from './fixtures.js';
import type { LatticeClient } from '@lattice/sdk';

/**
 * Lenses, through a real browser against a real server and a real Postgres.
 *
 * These are the claims that only an end-to-end run can make, and each one spans four systems that
 * would all pass against a mock:
 *
 *   - A query typed in ⌘K becomes a NODE — with a path, a channel and a row in `lens` — and the
 *     browser lands on it.
 *   - Its results come from THREE DIFFERENT AREAS on THREE DIFFERENT WORKFLOWS, which is the
 *     entire pitch: everything UI-related, linked and viewable together, without `UI` becoming a
 *     branch of the tree.
 *   - The rollups count the whole match set by `state_category`, so `Locked` in design and
 *     `Merged` in engineering are both `done` and nobody had to translate.
 *   - A state change made by somebody else moves the rollup **without a reload**, over the socket
 *     that is already open.
 *   - Grouping regroups the same page, and a facet group can legitimately contain a row that is
 *     also in another one.
 *
 * The tree below is built through the API for speed, and every assertion is made in the browser.
 * `#` is never typed into a query — the palette's own suite covers the grammar; this one covers
 * the seams.
 */

/**
 * A studio's worth of cross-cutting work.
 *
 * `discipline` is inheritable and is set on BRANCHES, not on leaves, so the rows a lens returns
 * are matching on a facet resolved from an ancestor — the M4 foundation — rather than on a tag
 * somebody remembered to put on every task. That is deliberate: a fixture that tagged each leaf
 * would pass with inheritance switched off.
 */
async function seed(api: LatticeClient): Promise<{ specId: string }> {
  await ensureFacetKey(api, 'discipline', ['ui', 'art', 'audio']);

  const design = await api.nodes.create({ title: 'Design', slug: 'Design', kind: 'area' });
  const art = await api.nodes.create({ title: 'Art', slug: 'Art', kind: 'area' });
  const engineering = await api.nodes.create({
    title: 'Engineering',
    slug: 'Engineering',
    kind: 'area',
  });
  const audio = await api.nodes.create({ title: 'Audio', slug: 'Audio', kind: 'area' });
  // A home for lenses, so the palette's parent guess has somewhere to land after the first one.
  await api.nodes.create({ title: 'Lens', slug: 'Lens', kind: 'area' });

  const branch = async (parentId: string, slug: string, discipline: string): Promise<string> => {
    const created = await api.nodes.create({
      parent: { id: parentId },
      title: slug,
      slug,
      kind: 'feature',
    });
    await api.facets.set(created.node.id, { key: 'discipline', value: discipline });
    return created.node.id;
  };

  /**
   * A leaf, in whatever workflow its KIND implies.
   *
   * `doc` runs on `design`, `bug` on `engineering`, `task` on `basic` — three workflows with
   * three different words for finished (`locked`, `merged`, `done`) and three different words for
   * started. That is the point of the fixture: the lens below spans all three and its rollup has
   * to be right anyway, which is only possible by counting `state_category`.
   */
  const leaf = async (
    parentId: string,
    slug: string,
    kind: 'task' | 'doc' | 'bug',
    state: string,
  ): Promise<string> => {
    const created = await api.nodes.create({ parent: { id: parentId }, title: slug, slug, kind });
    await api.nodes.patch(created.node.id, { state });
    return created.node.id;
  };

  // Three branches carrying `discipline:ui`, in three different areas.
  const designUi = await branch(design.node.id, 'Inventory', 'ui');
  const artUi = await branch(art.node.id, 'HUD', 'ui');
  const engUi = await branch(engineering.node.id, 'Frontend', 'ui');
  // And one that does not, so the lens is proved to be selecting rather than listing.
  const audioBranch = await branch(audio.node.id, 'Footsteps', 'audio');

  const spec = await leaf(designUi, 'Spec', 'doc', 'locked');
  await leaf(artUi, 'IconSet', 'task', 'blocked');
  await leaf(engUi, 'Widgets', 'bug', 'merged');
  await leaf(audioBranch, 'Mixing', 'task', 'active');

  return { specId: spec };
}

test.describe('lenses', () => {
  test('a query typed in the palette becomes a lens node with cross-branch results', async ({
    page,
    open,
    api,
    db,
  }) => {
    await seed(api);
    await open();
    await indexReady(page);

    // The moment the whole affordance exists for: a filter that turns out to be worth keeping,
    // saved without leaving the box it was typed in.
    await page.getByTestId('open-palette').click();
    await page.getByTestId('search-input').fill('facet:discipline=ui');
    await expect(page.getByTestId('search-result').first()).toBeVisible();

    await page.getByTestId('save-as-lens').click();
    await page.getByTestId('lens-title-input').fill('UI everywhere');
    await page.getByTestId('lens-parent-input').fill('Lens');
    await page.getByTestId('lens-save-submit').click();

    // It landed on the lens, and the lens is a node: same header, same breadcrumb, same page.
    await expect(page.getByTestId('lens-view')).toBeVisible();
    await expect(page.getByTestId('breadcrumb')).toContainText('Lens');
    await expect(page.getByTestId('node-title')).toHaveValue('UI everywhere');

    // The claim the API cannot be trusted to answer: a `lens` row, a `node` row, and a `channel`
    // row, all sharing one id.
    const rows = await db.query<{ id: string; query: string; channel_id: string | null }>(
      `SELECT l.id, l.query, c.id AS channel_id
         FROM lens l JOIN node n ON n.id = l.id LEFT JOIN channel c ON c.id = l.id`,
    );
    expect(rows.rowCount).toBe(1);
    expect(rows.rows[0]!.query).toBe('facet:discipline=ui');
    expect(rows.rows[0]!.channel_id).toBe(rows.rows[0]!.id);

    // Six matches, in three different areas, none of them from the audio branch. This is the
    // whole pitch — everything UI-related, together, without `UI` becoming a branch of the tree.
    const results = page.getByTestId('lens-row');
    await expect(results).toHaveCount(6);
    const paths = await results.evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute('data-path')),
    );
    expect(new Set(paths)).toEqual(
      new Set([
        'Design.Inventory',
        'Design.Inventory.Spec',
        'Art.HUD',
        'Art.HUD.IconSet',
        'Engineering.Frontend',
        'Engineering.Frontend.Widgets',
      ]),
    );

    // Counted by category over the whole set, never by literal state.
    const rollup = page.getByTestId('lens-rollup');
    await expect(rollup).toHaveAttribute('data-total', '6');
    await expect(rollup).toHaveAttribute('data-blocked', '1');

    // Three workflows in one list, each row saying its own workflow's word. `Locked` and
    // `Merged` are both `done`; nothing translated them and the rollup counted both anyway.
    await expect(results.filter({ hasText: 'Design.Inventory.Spec' })).toContainText('Locked');
    await expect(results.filter({ hasText: 'Engineering.Frontend.Widgets' })).toContainText(
      'Merged',
    );
    await expect(rollup).toContainText('2done');
  });

  test('a rollup follows somebody else’s state change over the socket, with no reload', async ({
    page,
    open,
    api,
  }) => {
    const { specId } = await seed(api);
    const lens = await api.lenses.create({
      parent: { path: 'Lens' },
      title: 'UI everywhere',
      query: 'facet:discipline=ui',
      pinned: true,
    });

    await open(`/n/${lens.lens.node.id}`);
    await expect(page.getByTestId('connection-badge')).toHaveAttribute('data-status', 'live');

    const rollup = page.getByTestId('lens-rollup');
    await expect(rollup).toHaveAttribute('data-total', '6');
    await expect(rollup).toHaveAttribute('data-blocked', '1');

    const loadId = await page.evaluate(
      () => (window as unknown as { __latticeLoadId: number }).__latticeLoadId,
    );

    // Somebody else — an agent over MCP, a script, another browser — blocks a node in a branch
    // this reader is not looking at. The number above the list is the thing that has to move.
    await api.nodes.patch(specId, { state: 'blocked' });

    await expect(rollup).toHaveAttribute('data-blocked', '2');
    await expect(rollup).toHaveAttribute('data-total', '6');
    expect(
      await page.evaluate(() => (window as unknown as { __latticeLoadId: number }).__latticeLoadId),
    ).toBe(loadId);
  });

  test('grouping regroups the same answer, and a multi-valued facet puts a row under two headings', async ({
    page,
    open,
    api,
  }) => {
    await seed(api);
    // `Art.HUD` carries both disciplines, which is the case the UI has to render honestly: it is
    // one row in two groups, so the group totals exceed the row count.
    await api.facets.set('Art.HUD', { key: 'discipline', value: 'art' });

    const lens = await api.lenses.create({
      parent: { path: 'Lens' },
      title: 'UI everywhere',
      query: 'facet:discipline=ui',
    });

    await open(`/n/${lens.lens.node.id}`);
    await expect(page.getByTestId('lens-row')).toHaveCount(6);
    // Ungrouped to start with.
    await expect(page.getByTestId('lens-group')).toHaveCount(0);

    await page.getByTestId('lens-group-by').selectOption('path:1');
    await expect(page.getByTestId('lens-group')).toHaveCount(3);
    const areas = await page
      .getByTestId('lens-group')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-group')));
    expect(new Set(areas)).toEqual(new Set(['Design', 'Art', 'Engineering']));

    await page.getByTestId('lens-group-by').selectOption('facet:discipline');
    // Two values across the set, `ui` on everything and `art` on one branch and what it passes
    // down. The banner that explains the overlap is on screen whenever grouping is on.
    await expect(page.getByTestId('lens-group').filter({ hasText: 'art' })).toBeVisible();
    await expect(page.getByText(/appears under each/)).toBeVisible();

    const hudRows = page.getByTestId('lens-row').filter({ hasText: 'Art.HUD.IconSet' });
    await expect(hudRows).toHaveCount(2);

    await page.getByTestId('lens-group-by').selectOption('');
    await expect(page.getByTestId('lens-group')).toHaveCount(0);
    await expect(page.getByTestId('lens-row')).toHaveCount(6);
  });

  test('a result row navigates into the node it names', async ({ page, open, api }) => {
    await seed(api);
    const lens = await api.lenses.create({
      parent: { path: 'Lens' },
      title: 'UI everywhere',
      query: 'facet:discipline=ui',
    });

    await open(`/n/${lens.lens.node.id}`);
    await page.getByTestId('lens-row').filter({ hasText: 'Art.HUD.IconSet' }).first().click();

    await expect(page.getByTestId('node-page')).toBeVisible();
    await expect(page.getByTestId('breadcrumb')).toContainText('IconSet');
    // And the facet it matched on is on that node's panel, marked as inherited from the branch
    // that actually authored it.
    const inherited = page.getByTestId('facet-chip').filter({ hasText: 'discipline:ui' });
    await expect(inherited).toHaveAttribute('data-origin', 'inherited');
  });

  test('editing the query changes the answer, and the edit survives a reload', async ({
    page,
    open,
    api,
  }) => {
    await seed(api);
    const lens = await api.lenses.create({
      parent: { path: 'Lens' },
      title: 'UI everywhere',
      query: 'facet:discipline=ui',
    });

    await open(`/n/${lens.lens.node.id}`);
    await expect(page.getByTestId('lens-row')).toHaveCount(6);

    const input = page.getByTestId('lens-query-input');
    await input.fill('facet:discipline=ui is:blocked');
    // Typing alone changes nothing on the server; the field says so.
    await expect(page.getByTestId('lens-draft-state')).toContainText('unsaved');
    await input.press('Enter');

    await expect(page.getByTestId('lens-row')).toHaveCount(1);
    await expect(page.getByTestId('lens-row').first()).toContainText('Art.HUD.IconSet');
    await expect(page.getByTestId('lens-rollup')).toHaveAttribute('data-blocked', '1');

    // It was written, not just rendered.
    expect((await api.lenses.get(lens.lens.node.id)).query).toBe('facet:discipline=ui is:blocked');
    await page.reload();
    await expect(input).toHaveValue('facet:discipline=ui is:blocked');
  });

  test('a malformed query is explained in place, exactly as it is in the palette', async ({
    page,
    open,
    api,
  }) => {
    await seed(api);
    const lens = await api.lenses.create({
      parent: { path: 'Lens' },
      title: 'UI everywhere',
      query: 'facet:discipline=ui',
    });

    await open(`/n/${lens.lens.node.id}`);
    await page.getByTestId('lens-query-input').fill('facet:discipline=ui colour:red');

    await expect(page.getByTestId('parse-error')).toBeVisible();
    await expect(page.getByTestId('error-span')).toBeVisible();
    // The saved answer is still on screen; a typo narrows, it never blanks.
    await expect(page.getByTestId('lens-row')).toHaveCount(6);
  });

  test('pinning puts a lens in the left pane, and unpinning takes it out', async ({
    page,
    open,
    api,
  }) => {
    await seed(api);
    const lens = await api.lenses.create({
      parent: { path: 'Lens' },
      title: 'UI everywhere',
      query: 'facet:discipline=ui',
      pinned: false,
    });

    await open(`/n/${lens.lens.node.id}`);
    await expect(page.getByTestId('pinned-lenses')).toHaveCount(0);

    // `click` rather than `check`: the box is controlled by the server's answer, so its DOM state
    // lags the click by a round trip and Playwright's own check/uncheck verification races it.
    // The assertion that matters is the pane next to it, which is the point of pinning at all.
    await page.getByTestId('lens-pinned').click();
    await expect(page.getByTestId('pinned-lens')).toHaveCount(1);
    await expect(page.getByTestId('pinned-lens')).toContainText('UI everywhere');
    await expect(page.getByTestId('lens-pinned')).toBeChecked();

    await page.getByTestId('lens-pinned').click();
    await expect(page.getByTestId('pinned-lenses')).toHaveCount(0);
  });

  test('a lens has a conversation, one click from its results', async ({ page, open, api }) => {
    await seed(api);
    const lens = await api.lenses.create({
      parent: { path: 'Lens' },
      title: 'UI everywhere',
      query: 'facet:discipline=ui',
    });

    await open(`/n/${lens.lens.node.id}`);
    await expect(page.getByTestId('lens-view')).toBeVisible();

    await page.getByTestId('lens-face-channel').click();
    await expect(page.getByTestId('channel')).toBeVisible();
    // The URL says which face, so the conversation is something you can send somebody.
    expect(page.url()).toContain('/channel');

    await page.getByTestId('lens-face-lens').click();
    await expect(page.getByTestId('lens-view')).toBeVisible();
  });

  test('a lens reference resolves on the lens page, where the palette cannot answer it', async ({
    page,
    open,
    api,
  }) => {
    await seed(api);
    const base = await api.lenses.create({
      parent: { path: 'Lens' },
      title: 'UI everywhere',
      query: 'facet:discipline=ui',
    });
    const derived = await api.lenses.create({
      parent: { path: 'Lens' },
      title: 'UI, blocked',
      query: `lens:${base.lens.node.path} is:blocked`,
    });

    await open(`/n/${derived.lens.node.id}`);
    // The server expanded the reference and shows what actually ran.
    await expect(page.getByText(/ran:.*facet:discipline=ui/)).toBeVisible();
    await expect(page.getByTestId('lens-row')).toHaveCount(1);
    await expect(page.getByTestId('lens-unsupported')).toHaveCount(0);

    // The palette is the deliberate contrast: a `lens:` term is declared unsupported by the local
    // index rather than paid for with a round trip in front of a keystroke.
    await indexReady(page);
    await page.getByTestId('open-palette').click();
    await page.getByTestId('search-input').fill(`lens:${base.lens.node.path}`);
    await expect(page.getByTestId('unsupported-note')).toBeVisible();
  });
});
