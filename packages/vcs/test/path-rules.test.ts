import type { VcsPathRule } from '@lattice/schema';
import { describe, expect, it } from 'vitest';
import { globMatch, globMatchDotted, isGlobPattern } from '../src/glob.js';
import { matchPathRules } from '../src/path-rules.js';

function rule(partial: Partial<VcsPathRule> & { id: string; match: string }): VcsPathRule {
  return { facets: [], priority: 0, caseSensitive: false, ...partial };
}

describe('globMatch', () => {
  it.each([
    ['//depot/Art/UI/...', '//depot/Art/UI/icon.png', true],
    ['//depot/Art/UI/...', '//depot/Art/UI/inventory/slot.png', true],
    ['//depot/Art/UI/...', '//depot/Art/Characters/hero.fbx', false],
    ['//depot/Art/**', '//depot/Art/UI/icon.png', true],
    ['Source/Inventory/**', 'Source/Inventory/Item.cpp', true],
    ['Source/Inventory/**', 'Source/Inventory/Deep/Nested/Item.cpp', true],
    ['Source/Inventory/**', 'Source/Combat/Item.cpp', false],
    ['Source/*/Item.cpp', 'Source/Inventory/Item.cpp', true],
    ['Source/*/Item.cpp', 'Source/Inventory/Deep/Item.cpp', false],
    ['Source/**/Item.cpp', 'Source/Inventory/Deep/Item.cpp', true],
    ['**/*.fbx', 'content/characters/hero.fbx', true],
    ['**/*.fbx', 'content/characters/hero.png', false],
    ['Content/Icon?.png', 'Content/IconA.png', true],
    ['Content/Icon?.png', 'Content/IconAB.png', false],
    ['refs/heads/*', 'refs/heads/main', true],
    ['refs/heads/*', 'refs/heads/feature/inventory', false],
    ['refs/heads/**', 'refs/heads/feature/inventory', true],
  ])('%s vs %s -> %s', (pattern, path, expected) => {
    expect(globMatch(pattern, path)).toBe(expected);
  });

  it('matches zero segments for a trailing globstar', () => {
    expect(globMatch('Source/**', 'Source')).toBe(true);
  });

  it('handles two globstars in one pattern', () => {
    expect(globMatch('**/UI/**', 'Content/Game/UI/Inventory/slot.png')).toBe(true);
    expect(globMatch('**/UI/**', 'Content/Game/HUD/slot.png')).toBe(false);
  });

  it('is case-insensitive by default and strict when asked', () => {
    expect(globMatch('//depot/art/...', '//DEPOT/Art/icon.png')).toBe(true);
    expect(globMatch('//depot/art/...', '//DEPOT/Art/icon.png', { caseSensitive: true })).toBe(
      false,
    );
  });

  it('keeps dots literal outside a bare `...` segment', () => {
    expect(globMatch('//depot/v1.0/...', '//depot/v1.0/file.txt')).toBe(true);
    expect(globMatch('//depot/v1.0/...', '//depot/v1X0/file.txt')).toBe(false);
  });

  it('matches dotted node selectors with the same engine', () => {
    expect(globMatchDotted('Game.**.UI', 'Game.Inventory.UI')).toBe(true);
    expect(globMatchDotted('Game.**.UI', 'Game.Deep.Nested.UI')).toBe(true);
    expect(globMatchDotted('Game.**.UI', 'Tech.Build.UI')).toBe(false);
  });

  it('tells a pattern from a literal', () => {
    expect(isGlobPattern('Game.Inventory.UI')).toBe(false);
    expect(isGlobPattern('Game.**.UI')).toBe(true);
    expect(isGlobPattern('//depot/Art/...')).toBe(true);
  });
});

describe('matchPathRules', () => {
  const artRule = rule({
    id: 'art-ui',
    match: '//depot/Art/UI/...',
    node: 'Game.**.UI',
    facets: [{ key: 'discipline', value: 'art' }],
  });
  const charactersRule = rule({
    id: 'art-characters',
    match: '//depot/Art/Characters/...',
    node: 'Game.Characters',
    facets: [{ key: 'discipline', value: 'art' }],
  });

  it('maps a depot path to a node and its facets', () => {
    const result = matchPathRules({
      changedPaths: ['//depot/Art/UI/inventory/slot.png'],
      rules: [artRule, charactersRule],
    });

    expect(result.targets).toEqual([
      {
        node: { selector: 'Game.**.UI', kind: 'pattern' },
        source: 'path-rule',
        facets: [{ key: 'discipline', value: 'art' }],
        ruleId: 'art-ui',
        matchedPaths: ['//depot/Art/UI/inventory/slot.png'],
      },
    ]);
    expect(result.unmatchedPaths).toEqual([]);
  });

  it('attaches to several nodes when a change touches several mapped trees', () => {
    const result = matchPathRules({
      changedPaths: ['//depot/Art/UI/slot.png', '//depot/Art/Characters/hero.fbx'],
      rules: [artRule, charactersRule],
    });

    expect(result.targets.map((t) => t.node.selector)).toEqual(['Game.**.UI', 'Game.Characters']);
  });

  it('reports a concrete node path as a path selector, not a pattern', () => {
    const result = matchPathRules({
      changedPaths: ['//depot/Art/Characters/hero.fbx'],
      rules: [charactersRule],
    });
    expect(result.targets[0]?.node).toEqual({ selector: 'Game.Characters', kind: 'path' });
  });

  it('gives each path to exactly one rule, highest priority first', () => {
    const broad = rule({ id: 'broad', match: '//depot/Art/...', node: 'Game.Art', priority: 0 });
    const specific = rule({
      id: 'specific',
      match: '//depot/Art/UI/...',
      node: 'Game.Inventory.UI',
      priority: 10,
    });

    const result = matchPathRules({
      changedPaths: ['//depot/Art/UI/slot.png', '//depot/Art/Props/crate.fbx'],
      rules: [broad, specific],
    });

    expect(result.targets).toHaveLength(2);
    expect(result.targets[0]).toMatchObject({
      ruleId: 'specific',
      matchedPaths: ['//depot/Art/UI/slot.png'],
    });
    expect(result.targets[1]).toMatchObject({
      ruleId: 'broad',
      matchedPaths: ['//depot/Art/Props/crate.fbx'],
    });
  });

  it('breaks a priority tie on declaration order', () => {
    const first = rule({ id: 'first', match: '//depot/Art/...', node: 'Game.First' });
    const second = rule({ id: 'second', match: '//depot/Art/...', node: 'Game.Second' });

    const result = matchPathRules({
      changedPaths: ['//depot/Art/UI/slot.png'],
      rules: [first, second],
    });

    expect(result.targets.map((t) => t.ruleId)).toEqual(['first']);
  });

  it('merges two rules that target the same node, keeping the higher-priority rule id', () => {
    const a = rule({
      id: 'code',
      match: 'Source/Inventory/**',
      node: 'Game.Inventory',
      priority: 5,
      facets: [{ key: 'discipline', value: 'eng' }],
    });
    const b = rule({
      id: 'assets',
      match: 'Content/Inventory/**',
      node: 'Game.Inventory',
      facets: [{ key: 'discipline', value: 'art' }],
    });

    const result = matchPathRules({
      changedPaths: ['Source/Inventory/Item.cpp', 'Content/Inventory/icon.png'],
      rules: [a, b],
    });

    expect(result.targets).toHaveLength(1);
    expect(result.targets[0]?.ruleId).toBe('code');
    expect(result.targets[0]?.matchedPaths).toEqual([
      'Source/Inventory/Item.cpp',
      'Content/Inventory/icon.png',
    ]);
    expect(result.targets[0]?.facets).toEqual([
      { key: 'discipline', value: 'eng' },
      { key: 'discipline', value: 'art' },
    ]);
  });

  it('collects facets from node-less rules as change-level facets', () => {
    const facetOnly = rule({
      id: 'all-art',
      match: '//depot/Art/...',
      facets: [{ key: 'discipline', value: 'art' }],
    });

    const result = matchPathRules({
      changedPaths: ['//depot/Art/Props/crate.fbx'],
      rules: [facetOnly],
    });

    expect(result.targets).toEqual([]);
    expect(result.changeFacets).toEqual([{ key: 'discipline', value: 'art' }]);
  });

  it('reports paths no rule claimed', () => {
    const result = matchPathRules({
      changedPaths: ['//depot/Art/UI/slot.png', '//depot/Audio/combat.wav'],
      rules: [artRule],
    });
    expect(result.unmatchedPaths).toEqual(['//depot/Audio/combat.wav']);
  });

  it('applies a ref-constrained rule only on a matching ref', () => {
    const refRule = rule({
      id: 'main-inventory',
      match: 'Source/Inventory/**',
      ref: 'refs/heads/*',
      node: 'Game.Inventory',
    });

    expect(
      matchPathRules({
        changedPaths: ['Source/Inventory/Item.cpp'],
        ref: 'refs/heads/main',
        rules: [refRule],
      }).targets.map((t) => t.node.selector),
    ).toEqual(['Game.Inventory']);

    expect(
      matchPathRules({
        changedPaths: ['Source/Inventory/Item.cpp'],
        ref: 'refs/tags/v1',
        rules: [refRule],
      }).targets,
    ).toEqual([]);
  });

  it('does not apply a ref-constrained rule when the provider reports no ref', () => {
    // Better unattributed and visible than attached under an assumption that may be wrong.
    const refRule = rule({
      id: 'main-only',
      match: 'Source/**',
      ref: 'refs/heads/main',
      node: 'Game.Inventory',
    });
    const result = matchPathRules({
      changedPaths: ['Source/Inventory/Item.cpp'],
      ref: null,
      rules: [refRule],
    });
    expect(result.targets).toEqual([]);
    expect(result.unmatchedPaths).toEqual(['Source/Inventory/Item.cpp']);
  });

  it('honours per-rule case sensitivity', () => {
    const strict = rule({
      id: 'strict',
      match: 'Content/UI/**',
      node: 'Game.Inventory.UI',
      caseSensitive: true,
    });
    expect(matchPathRules({ changedPaths: ['content/ui/x.png'], rules: [strict] }).targets).toEqual(
      [],
    );
    expect(
      matchPathRules({ changedPaths: ['Content/UI/x.png'], rules: [strict] }).targets,
    ).toHaveLength(1);
  });

  it('returns nothing for an empty rule set', () => {
    const result = matchPathRules({ changedPaths: ['Source/Item.cpp'], rules: [] });
    expect(result.targets).toEqual([]);
    expect(result.unmatchedPaths).toEqual(['Source/Item.cpp']);
  });
});
