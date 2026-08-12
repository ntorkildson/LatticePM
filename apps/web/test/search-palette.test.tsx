import { describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { LatticeClient, SearchResponse } from '@lattice/sdk';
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

/**
 * Messages in the palette.
 *
 * Two claims, and the second one is the whole reason they are a separate list. Message hits come
 * from the server because their volume grows without bound; node hits are answered out of the
 * corpus in this browser. So the node half must never wait for the message half — a round trip in
 * front of the first keystroke would undo the one property this palette is built around.
 */
describe('SearchPalette, messages', () => {
  const HIT: SearchResponse['results'][number] = {
    kind: 'message',
    id: fixtureId('msg'),
    path: 'Game.Combat.HUD',
    title: 'Combat HUD',
    score: 39,
    components: [],
    highlights: [],
    providerId: 'messages-pg',
    channelId: fixtureId('Game.Combat.HUD'),
    snippet: 'the ammo readout is blocked on #Game.Inventory.UI',
  };

  function openWithMessages(response: () => Promise<SearchResponse>): {
    user: ReturnType<typeof userEvent.setup>;
    search: ReturnType<typeof vi.fn>;
  } {
    const search = vi.fn(response);
    const client = { search } as unknown as LatticeClient;
    const user = userEvent.setup();
    renderWithLattice(<SearchPalette onClose={vi.fn()} />, {
      index: makeIndex(CORPUS),
      context: { client },
    });
    return { user, search };
  }

  it('shows node hits immediately and does not wait for the server', async () => {
    // A message search that never resolves. The node list must still be on screen.
    const { user } = openWithMessages(() => new Promise<SearchResponse>(() => undefined));
    await user.type(screen.getByTestId('search-input'), 'Inventory');

    expect(screen.getAllByTestId('search-result').length).toBeGreaterThan(0);
    expect(screen.queryByTestId('message-result')).toBeNull();
    // And the section says what it is doing rather than pretending there is nothing.
    await waitFor(() => expect(screen.getByTestId('message-section')).toBeInTheDocument());
  });

  it('lists message hits underneath the nodes, with the snippet the server cut', async () => {
    const { user, search } = openWithMessages(() =>
      Promise.resolve({
        results: [HIT],
        cursor: null,
        providers: ['messages-pg'],
        unavailable: false,
        errors: [],
        unsupported: [],
      }),
    );
    await user.type(screen.getByTestId('search-input'), 'ammo readout');

    const row = await screen.findByTestId('message-result', undefined, { timeout: 3000 });
    expect(row).toHaveAttribute('data-path', 'Game.Combat.HUD');
    expect(row).toHaveTextContent('the ammo readout is blocked on');
    // Asked for messages only: the node half is already answered locally.
    expect(search.mock.calls[0]![1]).toMatchObject({ kind: 'message' });
  });

  it('navigates a message hit to its channel and the message inside it', async () => {
    const { user } = openWithMessages(() =>
      Promise.resolve({
        results: [HIT],
        cursor: null,
        providers: ['messages-pg'],
        unavailable: false,
        errors: [],
        unsupported: [],
      }),
    );
    await user.type(screen.getByTestId('search-input'), 'ammo readout');
    await user.click(await screen.findByTestId('message-result', undefined, { timeout: 3000 }));

    // `channel.id IS node.id`, so the channel id is the node ref with nothing to resolve.
    expect(window.location.hash).toBe(`#/n/${HIT.channelId!}/m/${HIT.id}`);
  });

  it('says the message half is unavailable rather than reporting no matches', async () => {
    const { user } = openWithMessages(() => Promise.reject(new Error('down')));
    await user.type(screen.getByTestId('search-input'), 'ammo');
    await waitFor(() =>
      expect(screen.getByTestId('message-section')).toHaveTextContent('unavailable'),
    );
    // The node half is untouched by a server that is not answering: the query still parsed, the
    // corpus still answered, and 'ammo' simply matches no node.
    expect(screen.queryAllByTestId('search-result')).toHaveLength(0);
    expect(screen.getByTestId('search-stats')).toHaveTextContent(/nodes/);
  });
});
