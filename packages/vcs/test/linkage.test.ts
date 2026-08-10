import type { VcsChange, VcsPathRule } from '@lattice/schema';
import { describe, expect, it } from 'vitest';
import { DEFAULT_UNATTRIBUTED_NODE, linkChange, linkVcsChange } from '../src/linkage.js';
import { MemoryVcsProvider } from '../src/providers/memory.js';

const rules: VcsPathRule[] = [
  {
    id: 'art-ui',
    match: '//depot/Art/UI/...',
    node: 'Game.Inventory.UI',
    facets: [{ key: 'discipline', value: 'art' }],
    priority: 0,
    caseSensitive: false,
  },
  {
    id: 'code-inventory',
    match: 'Source/Inventory/**',
    node: 'Game.Inventory',
    facets: [],
    priority: 0,
    caseSensitive: false,
  },
];

describe('linkChange — fallback ordering', () => {
  it('an explicit inline reference wins outright', () => {
    const linkage = linkChange({
      message: 'Fix slot rounding #Game.Combat.HUD',
      changedPaths: ['//depot/Art/UI/slot.png'],
      rules,
    });

    expect(linkage.resolution).toBe('explicit');
    expect(linkage.targets).toEqual([
      {
        node: { selector: 'Game.Combat.HUD', kind: 'path' },
        source: 'explicit-inline',
        facets: [],
        matchedPaths: [],
      },
    ]);
  });

  it('an explicit trailer wins outright', () => {
    const linkage = linkChange({
      message: 'Fix stack-split rounding on partial pickups\n\nLattice: Game.Inventory.UI',
      changedPaths: ['Source/Inventory/Item.cpp'],
      rules,
    });

    expect(linkage.resolution).toBe('explicit');
    expect(linkage.targets.map((t) => t.source)).toEqual(['explicit-trailer']);
  });

  it('"outright" means path rules do not also run', () => {
    // The rule would have matched `Game.Inventory` and added a facet. It must not: a human who
    // wrote the reference said where this belongs, and adding to it makes that statement false.
    const linkage = linkChange({
      message: 'Refactor #Game.Combat.HUD',
      changedPaths: ['Source/Inventory/Item.cpp', '//depot/Art/UI/slot.png'],
      rules,
    });

    expect(linkage.targets).toHaveLength(1);
    expect(linkage.targets[0]?.node.selector).toBe('Game.Combat.HUD');
    expect(linkage.targets[0]?.facets).toEqual([]);
  });

  it('falls back to path rules when there is no reference', () => {
    const linkage = linkChange({
      message: 'Reexport inventory icons at 2x',
      changedPaths: ['//depot/Art/UI/slot.png'],
      rules,
    });

    expect(linkage.resolution).toBe('path-rule');
    expect(linkage.targets).toEqual([
      {
        node: { selector: 'Game.Inventory.UI', kind: 'path' },
        source: 'path-rule',
        facets: [{ key: 'discipline', value: 'art' }],
        ruleId: 'art-ui',
        matchedPaths: ['//depot/Art/UI/slot.png'],
      },
    ]);
  });

  it('attaches to several nodes when a change touches several mapped trees', () => {
    const linkage = linkChange({
      message: 'Wire the new icons up',
      changedPaths: ['//depot/Art/UI/slot.png', 'Source/Inventory/Item.cpp'],
      rules,
    });

    expect(linkage.resolution).toBe('path-rule');
    expect(linkage.targets.map((t) => t.node.selector)).toEqual([
      'Game.Inventory.UI',
      'Game.Inventory',
    ]);
  });

  it('lands in the unattributed bucket when neither tier matches', () => {
    const linkage = linkChange({
      message: 'Tweak the audio mix',
      changedPaths: ['//depot/Audio/combat.wav'],
      rules,
    });

    expect(linkage).toEqual({
      resolution: 'unattributed',
      targets: [
        {
          node: { selector: DEFAULT_UNATTRIBUTED_NODE, kind: 'path' },
          source: 'unattributed',
          facets: [],
          matchedPaths: [],
        },
      ],
    });
  });

  it('never returns an empty target list', () => {
    for (const input of [
      { message: '' },
      { message: 'no refs', changedPaths: [] },
      { message: 'no refs', changedPaths: ['x'], rules: [] },
      { message: 'no refs', changedPaths: null },
    ]) {
      expect(linkChange(input).targets.length).toBeGreaterThan(0);
    }
  });

  it('honours a configured bucket node', () => {
    const linkage = linkChange({ message: 'x', unattributedNode: 'Meta.Inbox' });
    expect(linkage.targets[0]?.node.selector).toBe('Meta.Inbox');
  });

  it('cannot run path rules when the provider has not resolved paths yet', () => {
    // `changedPaths: null` is what a Lore or Perforce event looks like before the second call.
    const linkage = linkChange({ message: 'Reexport icons', changedPaths: null, rules });
    expect(linkage.resolution).toBe('unattributed');
  });

  it('ignores a reference inside a code block and falls through to path rules', () => {
    const message = [
      'Reexport icons',
      '',
      '```',
      'see #Game.Combat.HUD in the old script',
      '```',
    ].join('\n');

    const linkage = linkChange({ message, changedPaths: ['//depot/Art/UI/slot.png'], rules });
    expect(linkage.resolution).toBe('path-rule');
    expect(linkage.targets[0]?.node.selector).toBe('Game.Inventory.UI');
  });

  it('reports a node pattern target as a pattern for the caller to resolve', () => {
    const linkage = linkChange({
      message: 'icons',
      changedPaths: ['//depot/Art/UI/slot.png'],
      rules: [
        {
          id: 'pattern',
          match: '//depot/Art/UI/...',
          node: 'Game.**.UI',
          facets: [],
          priority: 0,
          caseSensitive: false,
        },
      ],
    });
    expect(linkage.targets[0]?.node).toEqual({ selector: 'Game.**.UI', kind: 'pattern' });
  });
});

describe('linkChange — knownNode', () => {
  const knownNode = (path: string): boolean => path.startsWith('Game.');

  it('drops an unresolvable reference and falls through to path rules', () => {
    const linkage = linkChange({
      message: 'set the tint to #FF00AA',
      changedPaths: ['//depot/Art/UI/slot.png'],
      rules,
      knownNode,
    });

    expect(linkage.resolution).toBe('path-rule');
    expect(linkage.targets[0]?.node.selector).toBe('Game.Inventory.UI');
  });

  it('keeps the references that do resolve', () => {
    const linkage = linkChange({
      message: 'touches #Game.Combat.HUD and #Nonsense.Typo',
      rules,
      knownNode,
    });

    expect(linkage.resolution).toBe('explicit');
    expect(linkage.targets.map((t) => t.node.selector)).toEqual(['Game.Combat.HUD']);
  });

  it('falls all the way to the bucket when nothing resolves and no rule matches', () => {
    const linkage = linkChange({ message: 'fixes #1234 and #Nope.Nope', knownNode });
    expect(linkage.resolution).toBe('unattributed');
  });
});

function required(change: VcsChange | null): VcsChange {
  if (change === null) throw new Error('expected the provider to have this change');
  return change;
}

describe('linkVcsChange', () => {
  it('links a change record straight off a provider', async () => {
    const provider = new MemoryVcsProvider({
      changes: [
        {
          id: 'c1',
          message: 'Reexport inventory icons',
          changedPaths: ['//depot/Art/UI/slot.png'],
          ref: 'refs/heads/main',
        },
      ],
    });

    const linkage = linkVcsChange(required(await provider.getChange('c1')), { rules });

    expect(linkage.resolution).toBe('path-rule');
    expect(linkage.targets[0]?.node.selector).toBe('Game.Inventory.UI');
  });

  it('carries the ref through so ref-constrained rules apply', async () => {
    const refRules: VcsPathRule[] = [
      {
        id: 'main-only',
        match: 'Source/Inventory/**',
        ref: 'refs/heads/main',
        node: 'Game.Inventory',
        facets: [],
        priority: 0,
        caseSensitive: false,
      },
    ];
    const provider = new MemoryVcsProvider({
      changes: [
        {
          id: 'main',
          message: 'x',
          changedPaths: ['Source/Inventory/a.cpp'],
          ref: 'refs/heads/main',
        },
        {
          id: 'side',
          message: 'x',
          changedPaths: ['Source/Inventory/a.cpp'],
          ref: 'refs/heads/wip',
        },
      ],
    });

    const onMain = required(await provider.getChange('main'));
    const onSide = required(await provider.getChange('side'));

    expect(linkVcsChange(onMain, { rules: refRules }).resolution).toBe('path-rule');
    expect(linkVcsChange(onSide, { rules: refRules }).resolution).toBe('unattributed');
  });
});
