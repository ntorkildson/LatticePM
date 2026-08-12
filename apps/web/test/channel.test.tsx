import { describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { LatticeClient, Message, MessagePage } from '@lattice/sdk';
import type { Node } from '@lattice/schema';
import { ChannelPanel } from '../src/components/channel/ChannelPanel.js';
import { fixtureId, makeIndex, renderWithLattice, TEST_PRINCIPAL } from './harness.js';

/**
 * The channel surface.
 *
 * The corpus is a real `LocalNodeProvider`, because two of the claims under test are about it:
 * that a `#path` in a stored message becomes a link with no request, and that the composer's `#`
 * menu is answered from the same in-browser index the ⌘K palette uses. Everything else — the
 * messages, the decisions, the digest — is stubbed at the SDK boundary, which is the only place
 * this app talks to a server.
 */

const INDEX = makeIndex([
  { path: 'Game', title: 'Game' },
  { path: 'Game.Inventory', title: 'Inventory' },
  { path: 'Game.Inventory.UI', title: 'Inventory UI' },
  { path: 'Game.Combat', title: 'Combat' },
  { path: 'Game.Combat.HUD', title: 'Combat HUD' },
]);

const HUD: Node = {
  id: fixtureId('Game.Combat.HUD'),
  parentId: fixtureId('Game.Combat'),
  path: 'Game.Combat.HUD',
  slug: 'HUD',
  title: 'Combat HUD',
  kind: 'feature',
  workflowId: fixtureId('basic'),
  state: 'idea',
  stateCategory: 'open',
  progress: null,
  objective: null,
  body: null,
  ext: {},
  assigneeId: null,
  pmId: null,
  sortKey: 'm',
  facetsResolved: {},
  createdBy: null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
  archivedAt: null,
};

const OTHER_PRINCIPAL_ID = fixtureId('dana');

function message(overrides: Partial<Message> & { id: string; text: string }): Message {
  return {
    id: overrides.id,
    channelId: HUD.id,
    authorId: overrides.authorId ?? TEST_PRINCIPAL.id,
    class: 'user',
    body: [{ type: 'text', spans: [{ text: overrides.text }] }],
    threadTs: overrides.threadTs ?? null,
    revision: 0,
    isDecision: overrides.isDecision ?? false,
    decidedBy: overrides.decidedBy ?? null,
    decidedAt: overrides.decidedAt ?? null,
    decisionNote: overrides.decisionNote ?? null,
    supersededBy: null,
    createdAt: overrides.createdAt ?? new Date('2026-02-01T10:00:00Z'),
    editedAt: null,
    deletedAt: overrides.deletedAt ?? null,
  };
}

/**
 * A last page.
 *
 * `nextCursor` is a parameter because a real last page CAN carry one: `cursorPageFields` in
 * @lattice/schema says the two fields answer different questions, and `toPage` mints a cursor
 * from the last row whether or not there is anything after it — it is where a poller would
 * resume. `hasMore` is the field that says whether to ask again.
 */
function page(messages: Message[], nextCursor: string | null = null): MessagePage {
  return { messages, nextCursor, hasMore: false };
}

interface Stubs {
  messages: Message[];
  /** Sent back on the final page, to prove the client pages on `hasMore` and not on this. */
  trailingCursor?: string;
  decisions?: Message[];
  digestOn?: boolean;
  digestEntries?: { message: Message; channel: { id: string; path: string; title: string } }[];
  inbound?: {
    reference: {
      id: string;
      messageId: string;
      sourceChannelId: string;
      targetNodeId: string;
      refText: string;
      createdAt: Date;
    };
    message: Message;
    source: { id: string; path: string; title: string };
  }[];
}

function stub(config: Stubs) {
  const post = vi.fn((input: { body: unknown }) =>
    Promise.resolve({
      message: message({ id: fixtureId('new'), text: 'x' }),
      references: [],
      unresolvedReferences: [] as string[],
      eventSeq: 1n,
      ...(input === undefined ? {} : {}),
    }),
  );
  const decide = vi
    .fn()
    .mockResolvedValue({ message: config.messages[0], superseded: null, eventSeq: 2n });
  const undecide = vi
    .fn()
    .mockResolvedValue({ message: config.messages[0], superseded: null, eventSeq: 2n });
  const edit = vi.fn().mockResolvedValue({
    message: config.messages[0],
    references: [],
    unresolvedReferences: [],
    eventSeqs: [3n],
  });
  const remove = vi.fn().mockResolvedValue(4n);
  const setDigest = vi.fn().mockResolvedValue({
    settings: { channelId: HUD.id, digestDescendants: true, createdAt: new Date(0) },
    eventSeq: 5n,
  });
  const markRead = vi.fn().mockResolvedValue({
    channelId: HUD.id,
    lastReadAt: new Date(),
    lastReadMessageId: null,
    unread: 0,
  });

  const client = {
    principals: {
      list: () =>
        Promise.resolve([
          TEST_PRINCIPAL,
          {
            ...TEST_PRINCIPAL,
            id: OTHER_PRINCIPAL_ID,
            handle: 'dana',
            displayName: 'Dana',
            role: 'contractor' as const,
          },
        ]),
    },
    chat: {
      messages: (_ref: string, query: { threadTs?: string } = {}) =>
        Promise.resolve(
          page(
            query.threadTs === undefined
              ? config.messages.filter((m) => m.threadTs === null)
              : config.messages.filter((m) => m.threadTs === query.threadTs),
            config.trailingCursor ?? null,
          ),
        ),
      decisions: () =>
        Promise.resolve({ decisions: config.decisions ?? [], nextCursor: null, hasMore: false }),
      inboundReferences: () =>
        Promise.resolve({ references: config.inbound ?? [], nextCursor: null, hasMore: false }),
      digest: () =>
        Promise.resolve({
          entries: config.digestEntries ?? [],
          digestDescendants: config.digestOn ?? false,
          nextCursor: null,
          hasMore: false,
        }),
      channelSettings: () =>
        Promise.resolve({
          channelId: HUD.id,
          digestDescendants: config.digestOn ?? false,
          createdAt: new Date(0),
        }),
      unread: () => Promise.resolve([]),
      post,
      edit,
      delete: remove,
      decide,
      undecide,
      setDigest,
      markRead,
    },
  } as unknown as LatticeClient;

  return { client, post, decide, undecide, edit, remove, setDigest, markRead };
}

function render(config: Stubs, view: 'channel' | 'mentions' | 'digest' = 'channel') {
  const stubs = stub(config);
  renderWithLattice(<ChannelPanel node={HUD} view={view} highlightMessageId={null} />, {
    index: INDEX,
    context: { client: stubs.client },
  });
  return stubs;
}

describe('the channel', () => {
  it('is the node’s own conversation, keyed to the node’s own id', async () => {
    render({ messages: [message({ id: fixtureId('m1'), text: 'first' })] });
    expect(await screen.findByTestId('channel')).toHaveAttribute('data-node-id', HUD.id);
    expect(await screen.findByText('first')).toBeInTheDocument();
  });

  /**
   * A page envelope carries `nextCursor` AND `hasMore`, and they are not the same claim: the
   * cursor stays meaningful past the last row so a poller knows where to resume. A client that
   * pages on the cursor therefore never reaches the end — the "older messages" affordance stays
   * lit on a fully loaded channel and scrolling to the top spends a request finding nothing.
   */
  it('stops paging on hasMore, not on a cursor the last page still carries', async () => {
    render({
      messages: [message({ id: fixtureId('m1'), text: 'first' })],
      trailingCursor: 'a-cursor-that-is-not-null',
    });

    expect(await screen.findByText('first')).toBeInTheDocument();
    expect(screen.queryByText(/scroll up for older messages/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/loading older/i)).not.toBeInTheDocument();
  });

  it('renders a resolved #path as a link to the node and an unresolvable one as text', async () => {
    render({
      messages: [
        message({
          id: fixtureId('m1'),
          text: 'blocked on #Game.Inventory.UI, and #Game.Nowhere does not exist',
        }),
      ],
    });

    const link = await screen.findByTestId('mention-link');
    expect(link).toHaveAttribute('data-path', 'Game.Inventory.UI');
    expect(link).toHaveAttribute('href', '#/n/Game.Inventory.UI');
    expect(link).toHaveTextContent('#Game.Inventory.UI');

    const plain = await screen.findByTestId('mention-unresolved');
    expect(plain).toHaveTextContent('#Game.Nowhere');
    expect(plain.tagName).not.toBe('A');
  });

  it('offers `#` autocomplete out of the local corpus, with no request', async () => {
    const user = userEvent.setup();
    render({ messages: [] });

    const composer = await screen.findByTestId('composer-input');
    await user.click(composer);
    await user.type(composer, 'blocked on #Game.Inv');

    const menu = await screen.findByTestId('mention-menu');
    const paths = within(menu)
      .getAllByTestId('mention-option')
      .map((option) => option.getAttribute('data-path'));
    expect(paths).toContain('Game.Inventory');
    expect(paths).toContain('Game.Inventory.UI');
    expect(paths).not.toContain('Game.Combat');
  });

  it('completes the token in place and posts the full path', async () => {
    const user = userEvent.setup();
    const stubs = render({ messages: [] });

    const composer = await screen.findByTestId('composer-input');
    await user.click(composer);
    await user.type(composer, 'see #Game.Inv');
    await user.click(
      within(await screen.findByTestId('mention-menu')).getByText('#Game.Inventory.UI'),
    );

    expect(composer).toHaveValue('see #Game.Inventory.UI ');

    await user.type(composer, 'today{Enter}');
    await waitFor(() => expect(stubs.post).toHaveBeenCalled());
    expect(stubs.post.mock.calls[0]![0]).toMatchObject({
      channel: HUD.id,
      body: [{ type: 'text', spans: [{ text: 'see #Game.Inventory.UI today' }] }],
    });
  });

  it('accepts a suggestion with Enter while the menu is open, and only sends once it is closed', async () => {
    const user = userEvent.setup();
    const stubs = render({ messages: [] });

    const composer = await screen.findByTestId('composer-input');
    await user.click(composer);
    await user.type(composer, '#Game.Inventory.U');
    await screen.findByTestId('mention-menu');
    await user.keyboard('{Enter}');

    // The Enter completed the path; it did not post a half-typed mention.
    expect(stubs.post).not.toHaveBeenCalled();
    expect(composer).toHaveValue('#Game.Inventory.UI ');
  });

  it('promotes a message to a Decision and pins it', async () => {
    const user = userEvent.setup();
    const decided = message({
      id: fixtureId('m1'),
      text: 'we ship the drop shadow',
      isDecision: true,
      decidedAt: new Date('2026-02-01T11:00:00Z'),
      decidedBy: TEST_PRINCIPAL.id,
      decisionNote: 'agreed in review',
    });
    const stubs = render({ messages: [decided], decisions: [decided] });

    // Pinned, above the conversation.
    const pinned = await screen.findByTestId('pinned-decision');
    expect(pinned).toHaveTextContent('we ship the drop shadow');
    expect(pinned).toHaveTextContent('agreed in review');
    expect(await screen.findByTestId('decision-badge')).toBeInTheDocument();

    // And demotable, because a Decision is a message promoted rather than a second table.
    await user.click(await screen.findByTestId('undecide'));
    await waitFor(() => expect(stubs.undecide).toHaveBeenCalledWith(decided.id, expect.anything()));
  });

  it('promotes with `decide` when the message is not one yet', async () => {
    const user = userEvent.setup();
    const plain = message({ id: fixtureId('m1'), text: 'lets do it this way' });
    const stubs = render({ messages: [plain] });

    await user.click(await screen.findByTestId('decide'));
    await waitFor(() => expect(stubs.decide).toHaveBeenCalled());
    expect(stubs.decide.mock.calls[0]![0]).toBe(plain.id);
  });

  it('lets you edit your own message and nobody else’s', async () => {
    const mine = message({ id: fixtureId('m1'), text: 'mine' });
    const theirs = message({ id: fixtureId('m2'), text: 'theirs', authorId: OTHER_PRINCIPAL_ID });
    render({ messages: [mine, theirs] });

    await screen.findByText('theirs');
    // Pages arrive newest-first and the list reverses them, so find each row by its id rather
    // than by position.
    const row = (id: string): HTMLElement =>
      document.querySelector<HTMLElement>(`[data-testid="message"][data-message-id="${id}"]`)!;
    expect(within(row(mine.id)).queryByTestId('edit-message')).not.toBeNull();
    expect(within(row(theirs.id)).queryByTestId('edit-message')).toBeNull();
    // An admin may still delete somebody else's — moderation has to be possible.
    expect(within(row(theirs.id)).queryByTestId('delete-message')).not.toBeNull();
  });

  it('edits in place, replacing the whole body', async () => {
    const user = userEvent.setup();
    const mine = message({ id: fixtureId('m1'), text: 'the meters need a drop shadow' });
    const stubs = render({ messages: [mine] });

    await user.click(await screen.findByTestId('edit-message'));
    const box = await screen.findByTestId('edit-input');
    await user.clear(box);
    await user.type(box, 'the meters need an outline{Enter}');

    await waitFor(() => expect(stubs.edit).toHaveBeenCalled());
    expect(stubs.edit.mock.calls[0]![0]).toBe(mine.id);
    expect(stubs.edit.mock.calls[0]![1]).toEqual([
      { type: 'text', spans: [{ text: 'the meters need an outline' }] },
    ]);
  });

  it('asks twice before deleting, because there is no un-delete', async () => {
    const user = userEvent.setup();
    const mine = message({ id: fixtureId('m1'), text: 'oops' });
    const stubs = render({ messages: [mine] });

    const button = await screen.findByTestId('delete-message');
    await user.click(button);
    expect(stubs.remove).not.toHaveBeenCalled();
    expect(button).toHaveTextContent('really?');

    await user.click(button);
    await waitFor(() => expect(stubs.remove).toHaveBeenCalledWith(mine.id, expect.anything()));
  });

  it('shows a deleted message’s place and not its text', async () => {
    render({
      messages: [
        message({ id: fixtureId('m1'), text: 'regrettable', deletedAt: new Date('2026-02-02') }),
      ],
    });
    expect(await screen.findByText('message deleted')).toBeInTheDocument();
    expect(screen.queryByText('regrettable')).toBeNull();
  });

  it('opens a thread on demand and posts a reply into it', async () => {
    const user = userEvent.setup();
    const parent = message({ id: fixtureId('m1'), text: 'top level' });
    const reply = message({ id: fixtureId('m2'), text: 'a reply', threadTs: parent.id });
    const stubs = render({ messages: [parent, reply] });

    // The reply is not in the top-level list; a thread is a separate page of the same channel.
    await screen.findByText('top level');
    expect(screen.queryByText('a reply')).toBeNull();

    await user.click(await screen.findByRole('button', { name: 'Reply in a thread' }));
    const thread = await screen.findByTestId('thread');
    expect(thread).toHaveAttribute('data-thread-of', parent.id);
    expect(await within(thread).findByText('a reply')).toBeInTheDocument();

    await user.type(within(thread).getByTestId('composer-input'), 'and another{Enter}');
    await waitFor(() => expect(stubs.post).toHaveBeenCalled());
    expect(stubs.post.mock.calls[0]![0]).toMatchObject({ threadTs: parent.id });
  });
});

describe('mentions, seen from the node that was mentioned', () => {
  it('shows what other channels said about this node, and where they said it', async () => {
    const said = message({ id: fixtureId('m1'), text: 'blocked on #Game.Inventory.UI' });
    render(
      {
        messages: [],
        inbound: [
          {
            reference: {
              id: fixtureId('r1'),
              messageId: said.id,
              sourceChannelId: fixtureId('Game.Combat.HUD'),
              targetNodeId: fixtureId('Game.Inventory.UI'),
              refText: '#Game.Inventory.UI',
              createdAt: new Date('2026-02-01T10:00:00Z'),
            },
            message: said,
            source: {
              id: fixtureId('Game.Combat.HUD'),
              path: 'Game.Combat.HUD',
              title: 'Combat HUD',
            },
          },
        ],
      },
      'mentions',
    );

    const row = await screen.findByTestId('inbound-reference');
    expect(row).toHaveAttribute('data-source-path', 'Game.Combat.HUD');
    expect(row).toHaveTextContent('blocked on #Game.Inventory.UI');
    // The conversation continues where it started, so the link goes to the source channel.
    expect(within(row).getByText('Game.Combat.HUD')).toHaveAttribute('href', '#/n/Game.Combat.HUD');
    expect(within(row).getByText(/open in/)).toHaveAttribute(
      'href',
      `#/n/Game.Combat.HUD/m/${said.id}`,
    );
  });

  it('says so plainly when nothing points here', async () => {
    render({ messages: [] }, 'mentions');
    expect(await screen.findByTestId('mentions-empty')).toHaveTextContent(/Nothing anywhere/i);
  });
});

describe('the descendant digest', () => {
  it('is opt-in, and says which state it is in', async () => {
    render({ messages: [], digestOn: false }, 'digest');
    expect(await screen.findByTestId('digest-toggle')).not.toBeChecked();
    expect(await screen.findByTestId('digest-off')).toHaveTextContent(/never folded into/i);
  });

  it('turns on for this node and shows activity from below it, naming the channel', async () => {
    const user = userEvent.setup();
    const child = message({ id: fixtureId('m1'), text: 'said in a child channel' });
    const stubs = render(
      {
        messages: [],
        digestOn: true,
        digestEntries: [
          {
            message: child,
            channel: {
              id: fixtureId('Game.Combat.HUD'),
              path: 'Game.Combat.HUD',
              title: 'Combat HUD',
            },
          },
        ],
      },
      'digest',
    );

    await waitFor(() => expect(screen.getByTestId('digest-toggle')).toBeChecked());
    const entry = await screen.findByTestId('digest-entry');
    expect(entry).toHaveAttribute('data-channel-path', 'Game.Combat.HUD');
    expect(entry).toHaveTextContent('said in a child channel');

    await user.click(screen.getByTestId('digest-toggle'));
    await waitFor(() => expect(stubs.setDigest).toHaveBeenCalled());
    expect(stubs.setDigest.mock.calls[0]![0]).toMatchObject({ digestDescendants: false });
  });

  it('never merges: the node’s own channel holds only its own messages', async () => {
    // Same stub, same node, digest on and a child entry present — and the Channel view is empty.
    const child = message({ id: fixtureId('m1'), text: 'said in a child channel' });
    render(
      {
        messages: [],
        digestOn: true,
        digestEntries: [
          {
            message: child,
            channel: { id: fixtureId('c'), path: 'Game.Combat.HUD', title: 'Combat HUD' },
          },
        ],
      },
      'channel',
    );

    expect(await screen.findByTestId('channel-empty')).toBeInTheDocument();
    expect(screen.queryByText('said in a child channel')).toBeNull();
  });
});
