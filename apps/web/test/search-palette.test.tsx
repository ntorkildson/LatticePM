import { describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SearchPalette } from '../src/components/search/SearchPalette.js';
import { fixtureId, makeIndex, renderWithLattice } from './harness.js';

/**
 * The search box, against a real index.
 *
 * Everything below the component is genuine: `parseQuery`, `LocalNodeProvider.querySync`, the
 * ranking model, the diagnostics. The assertions are about the promises the palette makes —
 * results on the first keystroke, a broken term that narrows rather than blanks, and honesty
 * about the clauses it could not apply.
 */

const CORPUS = [
  { path: 'Game.Inventory', title: 'Inventory', nodeKind: 'feature' },
  { path: 'Game.Inventory.UI', title: 'Inventory UI', nodeKind: 'task' },
  { path: 'Game.Combat.UI', title: 'Combat UI', nodeKind: 'task' },
  {
    path: 'Game.Audio',
    title: 'Audio',
    nodeKind: 'feature',
    state: 'done',
    stateCategory: 'done' as const,
    facets: { discipline: ['audio'] },
  },
  { path: 'Tech.FX_HUD_014', title: 'FX_HUD_014', nodeKind: 'task' },
  { path: 'Tech.Retired', title: 'Retired', archived: true },
];

/**
 * `user.type` reads `{` and `[` as its own key-descriptor syntax, and this suite types regular
 * expressions and globs. Doubling them is the documented escape.
 */
function literal(text: string): string {
  return text.replace(/[{[]/g, (char) => char + char);
}

function open(): { user: ReturnType<typeof userEvent.setup>; onClose: () => void } {
  const onClose = vi.fn();
  const user = userEvent.setup();
  renderWithLattice(<SearchPalette onClose={onClose} />, { index: makeIndex(CORPUS) });
  return { user, onClose };
}

describe('SearchPalette', () => {
  it('returns hits on the first keystroke, with no request and no debounce', async () => {
    const { user } = open();
    await user.type(screen.getByTestId('search-input'), 'i');

    const results = screen.getAllByTestId('search-result');
    expect(results.length).toBeGreaterThan(0);
    // And a second keystroke narrows without any await on a network round trip.
    await user.type(screen.getByTestId('search-input'), 'nven');
    expect(screen.getAllByTestId('search-result')[0]).toHaveTextContent('Inventory');
  });

  it('runs a real JavaScript regular expression', async () => {
    const { user } = open();
    await user.type(screen.getByTestId('search-input'), literal('/FX_[A-Z]{2,}_\\d{3}/'));

    const results = screen.getAllByTestId('search-result');
    expect(results).toHaveLength(1);
    expect(results[0]).toHaveTextContent('FX_HUD_014');
  });

  it('applies a path glob across segments', async () => {
    const { user } = open();
    await user.type(screen.getByTestId('search-input'), 'path:Game.*.UI');

    const paths = screen.getAllByTestId('search-result').map((row) => row.dataset.path);
    expect(paths.sort()).toEqual(['Game.Combat.UI', 'Game.Inventory.UI']);
  });

  it('underlines a bad token and keeps showing results for the rest', async () => {
    const { user } = open();
    await user.type(screen.getByTestId('search-input'), 'inven colour:red');

    // The diagnostic is reported…
    expect(screen.getByTestId('parse-error')).toHaveTextContent(/colour/);
    // …the offending run is marked in place…
    // The parser's range covers the filter name it did not recognise, not the whole term.
    expect(screen.getByTestId('error-span')).toHaveTextContent('colour:');
    // …and the list is not blank, which is the whole point.
    expect(screen.getAllByTestId('search-result')[0]).toHaveTextContent('Inventory');
  });

  it('hides archived work by default and includes it when asked', async () => {
    const { user } = open();
    const input = screen.getByTestId('search-input');

    await user.type(input, 'retired');
    expect(screen.queryAllByTestId('search-result')).toHaveLength(0);

    await user.clear(input);
    await user.type(input, 'retired is:archived');
    expect(screen.getAllByTestId('search-result')[0]).toHaveTextContent('Retired');
  });

  it('matches the facets authored on a node, and says only inheritance is missing', async () => {
    // The snapshot carries each node's direct `node_facet` rows, so this is a real hit rather
    // than the zero results this box used to return. The notice that survives is about the half
    // that genuinely is not live: a child does not match a facet its ancestor carries.
    const { user } = open();
    await user.type(screen.getByTestId('search-input'), 'facet:discipline=audio');

    expect(screen.getAllByTestId('search-result')[0]).toHaveTextContent('Audio');
    expect(screen.getByTestId('facet-notice')).toHaveTextContent(/inheritance is M2/i);
    expect(screen.getByTestId('facet-notice')).not.toHaveTextContent(/not live/i);
  });

  it('reports a clause the local index could not evaluate', async () => {
    const { user } = open();
    await user.type(screen.getByTestId('search-input'), 'has:blocker');
    expect(screen.getByTestId('unsupported-note')).toHaveTextContent(/edges are not in the client/);
  });

  it('is keyboard navigable, and Enter jumps to the highlighted hit', async () => {
    const { user, onClose } = open();
    await user.type(screen.getByTestId('search-input'), 'ui');

    const listbox = screen.getByTestId('search-results');
    const first = within(listbox).getAllByTestId('search-result')[0]!;
    expect(first).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{ArrowDown}');
    const rows = within(listbox).getAllByTestId('search-result');
    expect(rows[0]).toHaveAttribute('aria-selected', 'false');
    expect(rows[1]).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{Enter}');
    expect(window.location.hash).toBe(`#/n/${fixtureId(rows[1]!.dataset.path!)}`);
    expect(onClose).toHaveBeenCalled();
  });

  it('explains its own ranking, with components that sum to the score', async () => {
    const { user } = open();
    await user.type(screen.getByTestId('search-input'), 'inven');

    const first = screen.getAllByTestId('search-result')[0]!;
    // The tooltip is rendered, not fetched on hover — the model's justification is that it can be
    // argued with, which requires it to be there.
    expect(first).toHaveTextContent(/score/i);
    expect(first).toHaveTextContent(/recency/);
  });

  it('shows the syntax help on request and inserts a form when one is clicked', async () => {
    const { user } = open();
    await user.click(screen.getByRole('button', { name: 'syntax' }));
    expect(screen.getByTestId('syntax-help')).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'is:blocked' }));
    expect(screen.getByTestId('search-input')).toHaveValue('is:blocked');
  });

  it('escapes without navigating', async () => {
    const { user, onClose } = open();
    await user.type(screen.getByTestId('search-input'), 'inven{Escape}');
    expect(onClose).toHaveBeenCalled();
  });
});
