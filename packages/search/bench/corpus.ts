import type { NodeSnapshotRow } from '@lattice/schema';

/**
 * A synthetic tree, shaped like a studio's rather than like a benchmark's.
 *
 * Uniform random strings would make every query either match everything or nothing, and would
 * flatter the scan by keeping the matcher's early exit hot. This generator produces the shape
 * the real thing has: a handful of roots, a long tail of leaves, repeated vocabulary across
 * branches, most nodes untouched for months and a few touched today.
 */

const ROOTS = ['Game', 'Tech', 'Ops', 'Meta', 'Art', 'Audio'];
const AREAS = [
  'Inventory',
  'Combat',
  'Levels',
  'Audio',
  'UI',
  'Build',
  'Pipeline',
  'Release',
  'Localization',
  'Networking',
  'Save',
  'Input',
  'Camera',
  'Physics',
  'Lighting',
  'Animation',
  'VFX',
  'Tools',
];
const SUBSYSTEMS = [
  'Grid',
  'Panel',
  'Icon',
  'Tooltip',
  'Loadout',
  'Melee',
  'Ranged',
  'HUD',
  'Reticle',
  'Mix',
  'Bus',
  'Reverb',
  'CI',
  'Packaging',
  'AssetImport',
  'Export',
  'StorePage',
  'Trailer',
];
const LEAVES = [
  'Layout',
  'Polish',
  'Pass',
  'Fix',
  'Spec',
  'Review',
  'Balance',
  'Retarget',
  'Bake',
  'Atlas',
  'Profile',
  'Cleanup',
  'Port',
  'Audit',
  'Rig',
  'Cache',
  'Stub',
  'Migration',
];
const STATES: Array<[string, 'open' | 'active' | 'blocked' | 'done' | 'dropped']> = [
  ['requested', 'open'],
  ['todo', 'open'],
  ['blockout', 'active'],
  ['in_progress', 'active'],
  ['in_review', 'active'],
  ['blocked_on_art', 'blocked'],
  ['approved', 'done'],
  ['merged', 'done'],
  ['dropped', 'dropped'],
];
const DISCIPLINES = ['art', 'eng', 'design', 'audio', 'anim', 'tools', 'marketing'];
const HANDLES = ['nate', 'dana', 'sam', 'agent:inv-pm', null];

/** Deterministic PRNG, so a slow run can be reproduced exactly. */
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function syntheticCorpus(count: number, seed = 20260810): NodeSnapshotRow[] {
  const random = mulberry32(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const now = Date.parse('2026-08-10T12:00:00.000Z');

  const rows: NodeSnapshotRow[] = [];
  const seen = new Set<string>();
  let serial = 0;

  while (rows.length < count) {
    const depth = 2 + Math.floor(random() * 4);
    const segments = [pick(ROOTS), pick(AREAS)];
    if (depth > 2) segments.push(pick(SUBSYSTEMS));
    if (depth > 3) segments.push(pick(LEAVES));
    if (depth > 4) segments.push(`${pick(LEAVES)}${Math.floor(random() * 900) + 100}`);

    let path = segments.join('.');
    if (seen.has(path)) {
      path = `${path}_${serial}`;
      if (seen.has(path)) continue;
    }
    seen.add(path);
    serial += 1;

    const [state, category] = pick(STATES);
    const ageDays = Math.floor(random() ** 3 * 400);

    rows.push({
      id: `00000000-0000-4000-8000-${String(serial).padStart(12, '0')}`,
      path,
      title: `${segments[segments.length - 1]} ${pick(LEAVES).toLowerCase()}`,
      kind: 'task',
      state,
      stateCategory: category,
      facets:
        random() < 0.6 ? { discipline: [pick(DISCIPLINES)], milestone: ['vertical-slice'] } : {},
      assignee: pick(HANDLES),
      pm: pick(HANDLES),
      author: pick(HANDLES),
      objective:
        random() < 0.25
          ? `Ship ${segments[segments.length - 1]} for FX_${pick(['MU', 'EXPL', 'AMB'])}_${String(
              Math.floor(random() * 900) + 100,
            )}`
          : null,
      updatedAt: now - ageDays * 86_400_000,
      archived: random() < 0.03,
    });
  }

  return rows;
}
