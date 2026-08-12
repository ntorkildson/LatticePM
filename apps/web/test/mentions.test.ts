import { describe, expect, it } from 'vitest';
import {
  applyMention,
  mentionCandidates,
  mentionTokenAt,
  resolveMention,
  segmentMessage,
} from '../src/lib/mentions.js';
import { bodyText, textBody } from '../src/lib/message-body.js';
import { fixtureId, makeIndex } from './harness.js';

/**
 * `#path` mentions, without a server.
 *
 * The corpus here is a real `LocalNodeProvider` loaded from a real snapshot, because the claim
 * being tested is precisely that resolution and autocomplete are answered from the corpus this
 * browser already holds — a stub would prove nothing about the thing that makes them free.
 */

const INDEX = makeIndex([
  { path: 'Game', title: 'Game' },
  { path: 'Game.Inventory', title: 'Inventory' },
  { path: 'Game.Inventory.UI', title: 'Inventory UI' },
  { path: 'Game.Inventory.Persistence', title: 'Inventory persistence' },
  { path: 'Game.Combat', title: 'Combat' },
  { path: 'Game.Combat.HUD', title: 'Combat HUD' },
  { path: 'Tech', title: 'Tech' },
]);

describe('segmentMessage', () => {
  it('splits a mention out of the prose around it', () => {
    const segments = segmentMessage('blocked on #Game.Inventory.UI today', INDEX);
    expect(segments.map((segment) => segment.kind)).toEqual(['text', 'ref', 'text']);
    expect(segments[1]).toMatchObject({
      kind: 'ref',
      text: '#Game.Inventory.UI',
      target: { path: 'Game.Inventory.UI', title: 'Inventory UI' },
    });
  });

  it('leaves a path that matches no node as plain text, which is the contract', () => {
    const segments = segmentMessage('see #Game.Nowhere', INDEX);
    expect(segments[1]).toMatchObject({ kind: 'ref', text: '#Game.Nowhere', target: null });
  });

  it('never links a `#` inside code — the same masking the server applied', () => {
    expect(segmentMessage('run `git rebase #Game.Combat` first', INDEX)).toEqual([
      { kind: 'text', text: 'run `git rebase #Game.Combat` first' },
    ]);
    const fenced = ['```', '# Game.Combat is a heading', '```'].join('\n');
    expect(segmentMessage(fenced, INDEX).every((segment) => segment.kind === 'text')).toBe(true);
  });

  it('refuses `#1234`, because issue-tracker muscle memory must not resolve to a node', () => {
    expect(segmentMessage('closes #1234', INDEX)).toEqual([{ kind: 'text', text: 'closes #1234' }]);
  });

  it('keeps a sentence-ending full stop out of the path', () => {
    const segments = segmentMessage('done in #Game.Combat.', INDEX);
    expect(segments[1]).toMatchObject({ text: '#Game.Combat' });
    expect(segments[2]).toEqual({ kind: 'text', text: '.' });
  });

  it('handles several mentions in one message, in order', () => {
    const segments = segmentMessage('#Tech and #Game.Combat.HUD', INDEX);
    expect(
      segments.filter((segment) => segment.kind === 'ref').map((segment) => segment.text),
    ).toEqual(['#Tech', '#Game.Combat.HUD']);
  });
});

describe('resolveMention', () => {
  it('is exact, not a prefix match', () => {
    expect(resolveMention(INDEX, 'Game.Inventory')?.path).toBe('Game.Inventory');
    // `Game.Inv` is a prefix of three real paths and is not itself one.
    expect(resolveMention(INDEX, 'Game.Inv')).toBeNull();
  });

  it('returns the node id, so a link can address the node rather than the address', () => {
    expect(resolveMention(INDEX, 'Game.Combat.HUD')?.id).toBe(fixtureId('Game.Combat.HUD'));
  });
});

describe('mentionTokenAt', () => {
  it('finds the token the caret is inside', () => {
    const text = 'blocked on #Game.Inv';
    expect(mentionTokenAt(text, text.length)).toEqual({ start: 11, end: 20, query: 'Game.Inv' });
  });

  it('offers everything on a bare `#`', () => {
    expect(mentionTokenAt('say #', 5)).toEqual({ start: 4, end: 5, query: '' });
  });

  it('closes as soon as the caret leaves the token', () => {
    expect(mentionTokenAt('#Game done', 10)).toBeNull();
  });

  it('ignores a `#` in the middle of a word, so `C#` and `#fff` never open a menu', () => {
    expect(mentionTokenAt('C#', 2)).toBeNull();
    expect(mentionTokenAt('rgb(#fff', 8)).not.toBeNull(); // `(` is a boundary — this one is a token
    expect(mentionTokenAt('a#b', 3)).toBeNull();
  });
});

describe('mentionCandidates', () => {
  it('answers from the corpus with no request, on the first character', () => {
    const paths = mentionCandidates(INDEX, 'Inv').map((candidate) => candidate.path);
    expect(paths).toContain('Game.Inventory');
    expect(paths).toContain('Game.Inventory.UI');
    expect(paths).not.toContain('Tech');
  });

  it('matches the path, not the title, so `#` means what it means in a message', () => {
    // `Combat HUD` is a title; `HUD` is a path segment. A `#` token is a path.
    expect(mentionCandidates(INDEX, 'HUD').map((c) => c.path)).toEqual(['Game.Combat.HUD']);
  });

  it('offers something for a bare `#` rather than nothing', () => {
    expect(mentionCandidates(INDEX, '').length).toBeGreaterThan(0);
  });
});

describe('applyMention', () => {
  it('replaces the token with the full path and leaves the caret after it', () => {
    const text = 'blocked on #Game.Inv';
    const token = mentionTokenAt(text, text.length)!;
    expect(applyMention(text, token, 'Game.Inventory.UI')).toEqual({
      text: 'blocked on #Game.Inventory.UI ',
      caret: 30,
    });
  });

  it('keeps whatever followed the caret, and does not double the space that is already there', () => {
    const text = 'see #Game.Inv later';
    const token = mentionTokenAt(text, 13)!;
    expect(applyMention(text, token, 'Game.Inventory').text).toBe('see #Game.Inventory later');
  });
});

describe('message bodies', () => {
  it('round-trips text through the block shape the provider has been tested against', () => {
    expect(textBody('hello')).toEqual([{ type: 'text', spans: [{ text: 'hello' }] }]);
    expect(bodyText(textBody('hello'))).toBe('hello');
  });

  it('reads a body written by something other than this composer', () => {
    expect(bodyText([{ type: 'paragraph', text: 'from elsewhere' }])).toBe('from elsewhere');
  });
});
