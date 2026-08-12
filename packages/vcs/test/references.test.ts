import { describe, expect, it } from 'vitest';
import {
  isValidNodePath,
  maskCodeRegions,
  parseNodeReferences,
  scanInlineReferences,
} from '../src/references.js';

describe('parseNodeReferences — inline references', () => {
  it('finds a single inline reference', () => {
    expect(parseNodeReferences('Fix rounding in #Game.Inventory.UI')).toEqual([
      { path: 'Game.Inventory.UI', source: 'explicit-inline' },
    ]);
  });

  it('finds several references in one message, in order of appearance', () => {
    const message = [
      'Share the icon atlas between #Game.Inventory.UI and #Game.Combat.HUD',
      '',
      'Also touches #Tech.Pipeline.AssetImport for the SVG step.',
    ].join('\n');

    expect(parseNodeReferences(message)).toEqual([
      { path: 'Game.Inventory.UI', source: 'explicit-inline' },
      { path: 'Game.Combat.HUD', source: 'explicit-inline' },
      { path: 'Tech.Pipeline.AssetImport', source: 'explicit-inline' },
    ]);
  });

  it('strips sentence punctuation but keeps the path', () => {
    expect(parseNodeReferences('Done with #Game.Inventory.UI.')).toEqual([
      { path: 'Game.Inventory.UI', source: 'explicit-inline' },
    ]);
    expect(parseNodeReferences('See (#Game.Combat.Melee) for context')).toEqual([
      { path: 'Game.Combat.Melee', source: 'explicit-inline' },
    ]);
  });

  it('deduplicates repeated references, keeping first-appearance order', () => {
    const message = '#Game.Combat.HUD then #Game.Inventory.UI then #Game.Combat.HUD again';
    expect(parseNodeReferences(message).map((r) => r.path)).toEqual([
      'Game.Combat.HUD',
      'Game.Inventory.UI',
    ]);
  });

  it('accepts a single-segment reference', () => {
    expect(parseNodeReferences('bump #Meta').map((r) => r.path)).toEqual(['Meta']);
  });
});

describe('parseNodeReferences — malformed references', () => {
  it.each([
    ['a bare hash', 'nothing to see # here'],
    ['an empty segment', 'broken #Game..Inventory reference'],
    ['a trailing-only path', 'broken #. reference'],
    ['a leading hyphen', 'broken #-Game.Inventory reference'],
    ['a hyphen segment mid-path', 'broken #Game.-Inventory reference'],
    ['an issue number', 'fixes #1234 from the old tracker'],
    ['a hash inside a word', 'the C# rewrite of Inventory'],
    ['a URL fragment', 'see https://wiki.studio/design#Game.Inventory for notes'],
  ])('ignores %s', (_label, message) => {
    expect(parseNodeReferences(message)).toEqual([]);
  });

  it('parses a hex colour as a syntactic reference — the caller must check the node exists', () => {
    // Known limitation, deliberately not patched here: `#FF00AA` is a valid path syntactically
    // and no amount of string analysis distinguishes it from a node called `FF00AA`. The remedy
    // is `linkChange({ knownNode })`, which drops references that do not resolve against the
    // tree and lets the change fall through to path rules.
    expect(parseNodeReferences('set the tint to #FF00AA.').map((r) => r.path)).toEqual(['FF00AA']);
  });

  it('rejects an over-long segment', () => {
    expect(parseNodeReferences(`#Game.${'A'.repeat(64)}`)).toEqual([]);
  });

  it('does not silently truncate a malformed path to its valid prefix', () => {
    // The failure this guards against: `#Game..Inventory` degrading to `Game`, which attaches
    // the change to the wrong node instead of leaving it unattributed and visible.
    expect(parseNodeReferences('#Game..Inventory').map((r) => r.path)).not.toContain('Game');
  });

  it('accepts a numeric leaf under a real parent', () => {
    expect(parseNodeReferences('ship #Ops.Release.2026').map((r) => r.path)).toEqual([
      'Ops.Release.2026',
    ]);
  });
});

describe('parseNodeReferences — code regions', () => {
  it('ignores references inside a fenced code block', () => {
    const message = [
      'Repro from the build log:',
      '',
      '```',
      '# comment about #Game.Inventory.UI',
      'echo "#Game.Combat.HUD"',
      '```',
      '',
      'Real reference: #Tech.Build.CI',
    ].join('\n');

    expect(parseNodeReferences(message)).toEqual([
      { path: 'Tech.Build.CI', source: 'explicit-inline' },
    ]);
  });

  it('ignores references in a fence with an info string and tilde fences', () => {
    const message = [
      '```sh',
      'grep -r "#Game.Inventory.UI" .',
      '```',
      '~~~',
      '#Game.Combat.HUD',
      '~~~',
      'kept: #Ops.Release.Steam',
    ].join('\n');

    expect(parseNodeReferences(message).map((r) => r.path)).toEqual(['Ops.Release.Steam']);
  });

  it('ignores references inside inline code spans', () => {
    const message = 'The literal `#Game.Inventory.UI` is a doc example; the work is #Tech.Build.CI';
    expect(parseNodeReferences(message).map((r) => r.path)).toEqual(['Tech.Build.CI']);
  });

  it('handles multi-backtick inline spans', () => {
    const message = 'Write ``a `#Game.Combat.HUD` chip`` in the docs. Actual: #Game.Inventory.UI';
    expect(parseNodeReferences(message).map((r) => r.path)).toEqual(['Game.Inventory.UI']);
  });

  it('treats an unbalanced backtick as prose, not as a code span', () => {
    expect(
      parseNodeReferences('half-open ` quote then #Game.Inventory.UI').map((r) => r.path),
    ).toEqual(['Game.Inventory.UI']);
  });

  it('ignores a trailer inside a fence', () => {
    const message = ['```', 'Lattice: Game.Inventory.UI', '```', 'no real reference here'].join(
      '\n',
    );
    expect(parseNodeReferences(message)).toEqual([]);
  });

  it('preserves offsets when masking, so line structure survives', () => {
    const message = 'a\n```\nsecret\n```\nb';
    const masked = maskCodeRegions(message);
    expect(masked.length).toBe(message.length);
    expect(masked.split('\n').length).toBe(message.split('\n').length);
    expect(masked).toContain('a\n   \n      \n   \nb');
  });
});

describe('parseNodeReferences — trailers', () => {
  it('parses the design-doc trailer form', () => {
    const message = [
      'Fix stack-split rounding on partial pickups',
      '',
      'Lattice: Game.Inventory.UI',
    ].join('\n');

    expect(parseNodeReferences(message)).toEqual([
      { path: 'Game.Inventory.UI', source: 'explicit-trailer' },
    ]);
  });

  it('parses several nodes from one trailer line', () => {
    const message = 'Retune combat mix\n\nLattice: Game.Audio.CombatMix, Game.Combat.Melee';
    expect(parseNodeReferences(message)).toEqual([
      { path: 'Game.Audio.CombatMix', source: 'explicit-trailer' },
      { path: 'Game.Combat.Melee', source: 'explicit-trailer' },
    ]);
  });

  it('parses multiple trailer lines and tolerates a leading hash', () => {
    const message = 'Work\n\nLattice: #Game.Inventory.UI\nLattice: Tech.Build.CI';
    expect(parseNodeReferences(message).map((r) => r.path)).toEqual([
      'Game.Inventory.UI',
      'Tech.Build.CI',
    ]);
  });

  it('matches the trailer key case-insensitively', () => {
    expect(parseNodeReferences('x\n\nlattice: Game.Inventory.UI')).toEqual([
      { path: 'Game.Inventory.UI', source: 'explicit-trailer' },
    ]);
  });

  it('honours configured trailer keys and rejects the default when overridden', () => {
    const message = 'x\n\nTracker: Game.Inventory.UI\nLattice: Game.Combat.HUD';
    expect(parseNodeReferences(message, { trailerKeys: ['Tracker'] }).map((r) => r.path)).toEqual([
      'Game.Inventory.UI',
    ]);
  });

  it('drops malformed paths inside an otherwise valid trailer', () => {
    const message = 'x\n\nLattice: Game..Inventory, Game.Combat.HUD, 42';
    expect(parseNodeReferences(message).map((r) => r.path)).toEqual(['Game.Combat.HUD']);
  });

  it('labels a path that appears both inline and in a trailer as the trailer form', () => {
    const message = 'Touches #Game.Inventory.UI\n\nLattice: Game.Inventory.UI';
    expect(parseNodeReferences(message)).toEqual([
      { path: 'Game.Inventory.UI', source: 'explicit-trailer' },
    ]);
  });

  it('keeps inline and trailer references together, inline first', () => {
    const message = 'Touches #Game.Combat.HUD\n\nLattice: Game.Inventory.UI';
    expect(parseNodeReferences(message)).toEqual([
      { path: 'Game.Combat.HUD', source: 'explicit-inline' },
      { path: 'Game.Inventory.UI', source: 'explicit-trailer' },
    ]);
  });

  it('ignores a trailer-looking line with no value', () => {
    expect(parseNodeReferences('x\n\nLattice:')).toEqual([]);
  });
});

describe('isValidNodePath', () => {
  it.each([
    ['Game', true],
    ['Game.Inventory.UI', true],
    ['Game.Inventory_UI', true],
    ['Game.Icon-Set', true],
    ['Ops.Release.2026', true],
    ['', false],
    ['Game..UI', false],
    ['Game.', false],
    ['.Game', false],
    ['Game.-UI', false],
    ['Game UI', false],
    ['1234', false],
    ['Game/Inventory', false],
  ])('%s -> %s', (value, expected) => {
    expect(isValidNodePath(value)).toBe(expected);
  });
});

/**
 * The same acceptance rule, with the offsets kept.
 *
 * `parseNodeReferences` answers "which nodes does this mention" and throws the positions away.
 * A renderer needs them — to draw `#Game.Inventory.UI` as a link and the prose around it as
 * prose — and the whole point of exposing this rather than letting a UI run its own regex is
 * that the two can never disagree about which characters were accepted.
 */
describe('scanInlineReferences', () => {
  it('reports the exact span the parser accepted', () => {
    const text = 'blocked on #Game.Inventory.UI today';
    expect(scanInlineReferences(text)).toEqual([{ start: 11, end: 29, path: 'Game.Inventory.UI' }]);
    expect(text.slice(11, 29)).toBe('#Game.Inventory.UI');
  });

  it('starts at the `#`, including when the reference opens the string', () => {
    expect(scanInlineReferences('#Game is first')).toEqual([{ start: 0, end: 5, path: 'Game' }]);
  });

  it('leaves a sentence-ending full stop out of the span', () => {
    const text = 'shipped in #Game.Combat.';
    const [span] = scanInlineReferences(text);
    expect(text.slice(span!.start, span!.end)).toBe('#Game.Combat');
  });

  it('offsets index the ORIGINAL string, not the masked one', () => {
    // The masking is length-preserving precisely so this holds; a `#` inside the code span is
    // skipped without shifting anything after it.
    const text = 'run `git rebase #Nope` then #Game.Combat';
    const spans = scanInlineReferences(text);
    expect(spans).toHaveLength(1);
    expect(text.slice(spans[0]!.start, spans[0]!.end)).toBe('#Game.Combat');
  });

  it('agrees with parseNodeReferences about what is a reference', () => {
    const text = [
      'closes #1234 and #Game..UI are not references',
      '#Game.Inventory.UI and #Tech are',
      '```',
      '# Game.Combat is a heading',
      '```',
    ].join('\n');
    expect(scanInlineReferences(text).map((span) => span.path)).toEqual([
      'Game.Inventory.UI',
      'Tech',
    ]);
    expect(parseNodeReferences(text, { trailerKeys: [] }).map((ref) => ref.path)).toEqual([
      'Game.Inventory.UI',
      'Tech',
    ]);
  });

  it('keeps duplicates, because a renderer draws every occurrence', () => {
    // `parseNodeReferences` dedupes by path; this does not, and must not.
    expect(scanInlineReferences('#Game and #Game again').map((s) => s.path)).toEqual([
      'Game',
      'Game',
    ]);
    expect(parseNodeReferences('#Game and #Game again').map((r) => r.path)).toEqual(['Game']);
  });
});
