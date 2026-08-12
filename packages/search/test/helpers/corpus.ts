import type { NodeDoc } from '../../src/types.js';
import type { StateCategory } from '@lattice/schema';

/**
 * A small corpus modelled on the design doc's worked tree (§3), with the studio's own workflow
 * states rather than the doc's obsolete fixed five — the whole point of D2 is that `blockout`
 * and `in_review` are rows, so the fixtures had better look like that.
 */

let counter = 0;

export interface DocOverrides {
  path: string;
  title?: string;
  nodeKind?: string;
  state?: string;
  stateCategory?: StateCategory;
  facets?: Record<string, string[]>;
  assignee?: string | null;
  pm?: string | null;
  author?: string | null;
  objective?: string | null;
  body?: string | null;
  updatedAt?: number;
  archived?: boolean;
  hasProgress?: boolean;
  id?: string;
}

export const NOW = Date.parse('2026-08-10T12:00:00.000Z');

export function daysAgo(days: number): number {
  return NOW - days * 86_400_000;
}

export function makeDoc(overrides: DocOverrides): NodeDoc {
  counter += 1;
  const segments = overrides.path.split('.');
  return {
    kind: 'node',
    id: overrides.id ?? `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`,
    path: overrides.path,
    title: overrides.title ?? segments[segments.length - 1]!,
    nodeKind: overrides.nodeKind ?? 'task',
    state: overrides.state ?? 'todo',
    stateCategory: overrides.stateCategory ?? 'open',
    facets: overrides.facets ?? {},
    assignee: overrides.assignee ?? null,
    pm: overrides.pm ?? null,
    author: overrides.author ?? null,
    objective: overrides.objective ?? null,
    body: overrides.body ?? null,
    updatedAt: overrides.updatedAt ?? daysAgo(30),
    archived: overrides.archived ?? false,
    hasProgress: overrides.hasProgress ?? false,
  };
}

export function studioCorpus(): NodeDoc[] {
  counter = 0;
  return [
    makeDoc({
      path: 'Game',
      title: 'Game',
      nodeKind: 'area',
      state: 'active',
      stateCategory: 'active',
    }),
    makeDoc({
      path: 'Game.Inventory',
      title: 'Inventory',
      nodeKind: 'area',
      state: 'active',
      stateCategory: 'active',
    }),
    makeDoc({
      path: 'Game.Inventory.UI',
      title: 'Inventory UI',
      nodeKind: 'feature',
      state: 'in_review',
      stateCategory: 'active',
      facets: { system: ['ui'], milestone: ['vertical-slice'] },
      assignee: 'dana',
      pm: 'nate',
      author: 'nate',
      objective: 'Grid inventory with drag-drop and controller nav.',
      updatedAt: daysAgo(1),
      hasProgress: true,
    }),
    makeDoc({
      path: 'Game.Inventory.UI.IconSet',
      title: 'Icon set',
      state: 'first_pass',
      stateCategory: 'active',
      facets: { discipline: ['art'], system: ['ui'] },
      assignee: 'dana',
      pm: 'casey',
      updatedAt: daysAgo(3),
    }),
    makeDoc({
      path: 'Game.Inventory.UI.GridLayout',
      title: 'Grid layout',
      state: 'approved',
      stateCategory: 'done',
      facets: { discipline: ['design', 'eng'] },
      updatedAt: daysAgo(40),
    }),
    makeDoc({
      path: 'Game.Inventory.Persistence',
      title: 'Save and load',
      state: 'blocked_on_tech',
      stateCategory: 'blocked',
      facets: { discipline: ['eng'], risk: ['high'] },
      updatedAt: daysAgo(9),
    }),
    makeDoc({
      path: 'Game.Combat.HUD',
      title: 'Combat HUD',
      state: 'todo',
      stateCategory: 'open',
      facets: { system: ['ui'] },
      updatedAt: daysAgo(20),
    }),
    makeDoc({
      path: 'Game.Combat.Melee.HitReaction',
      title: 'Hit reactions',
      state: 'blockout',
      stateCategory: 'active',
      facets: { discipline: ['anim'] },
      updatedAt: daysAgo(6),
    }),
    makeDoc({
      path: 'Game.Audio.CombatMix',
      title: 'Combat mix',
      state: 'awaiting_vo',
      stateCategory: 'blocked',
      facets: { discipline: ['audio'] },
      assignee: 'sam',
      updatedAt: daysAgo(12),
    }),
    makeDoc({
      path: 'Tech.Build.CI',
      title: 'Continuous integration',
      state: 'approved',
      stateCategory: 'done',
      facets: { discipline: ['eng'] },
      updatedAt: daysAgo(70),
    }),
    makeDoc({
      path: 'Tech.Build.UIPacker',
      title: 'UI atlas packer',
      state: 'todo',
      stateCategory: 'open',
      objective: 'Pack UI atlases for FX_MU_014 and friends.',
      updatedAt: daysAgo(15),
    }),
    makeDoc({
      path: 'Tech.Pipeline.AssetImport',
      title: 'Asset import',
      state: 'active',
      stateCategory: 'active',
      facets: { discipline: ['tools'] },
      author: 'nate',
      updatedAt: daysAgo(2),
    }),
    makeDoc({
      path: 'Ops.Release.Steam.StorePage',
      title: 'Steam store page',
      state: 'dropped_for_now',
      stateCategory: 'dropped',
      facets: { discipline: ['marketing'], platform: ['pc'] },
      updatedAt: daysAgo(120),
    }),
    makeDoc({
      path: 'Ops.Contractors.AudioVendor',
      title: 'Audio vendor',
      state: 'todo',
      stateCategory: 'open',
      archived: true,
      updatedAt: daysAgo(200),
    }),
    makeDoc({
      path: 'Meta.Lattice.SearchModule',
      title: 'Search module',
      state: 'active',
      stateCategory: 'active',
      objective: 'Everything-class search: instant, literal, regex.',
      author: 'nate',
      updatedAt: daysAgo(0),
    }),
  ];
}
