import { LIVE_CATEGORIES, type StateCategory } from '@lattice/schema';
import type { NodeDoc } from '../types.js';

/**
 * The client-side node corpus.
 *
 * Columnar, not an array of objects. A studio-scale tree is thousands of nodes and the whole
 * thing fits comfortably in memory (§6.2); what matters is that the scan touches contiguous
 * arrays of already-lowercased strings so a keystroke costs one pass of `indexOf` rather than a
 * pass of property lookups and `toLowerCase` calls. Everything the matcher needs in its inner
 * loop is precomputed at insert time, because insert happens once per delta and matching happens
 * once per keystroke.
 *
 * Rows are never compacted. An update rewrites its row in place, a delete tombstones it, and a
 * later insert reuses a free slot. That is what makes incremental delta application O(changed)
 * instead of O(corpus) — the requirement that keeps the index from stalling the UI thread every
 * time somebody renames a task.
 */

const LIVE_SET: ReadonlySet<string> = new Set<string>(LIVE_CATEGORIES);

export class NodeStore {
  /** id → row index. The only lookup structure; everything else is a positional array. */
  private readonly rowById = new Map<string, number>();
  private readonly freeRows: number[] = [];
  /** Lowercased parent path → live child count, for `has:children`. */
  private readonly childCounts = new Map<string, number>();

  readonly ids: string[] = [];
  readonly paths: string[] = [];
  readonly pathsLower: string[] = [];
  readonly segments: string[][] = [];
  readonly titles: string[] = [];
  readonly titlesLower: string[] = [];
  readonly nodeKinds: string[] = [];
  readonly states: string[] = [];
  readonly stateCategories: StateCategory[] = [];
  readonly facets: Array<Readonly<Record<string, readonly string[]>>> = [];
  /** All facet values joined and lowercased, for the bare-substring scan. */
  readonly facetText: string[] = [];
  readonly assignees: Array<string | null> = [];
  readonly pms: Array<string | null> = [];
  readonly authors: Array<string | null> = [];
  readonly objectives: string[] = [];
  readonly objectivesLower: string[] = [];
  readonly bodies: string[] = [];
  readonly bodiesLower: string[] = [];
  readonly updatedAt: number[] = [];
  readonly archived: boolean[] = [];
  readonly live: boolean[] = [];
  readonly hasProgress: boolean[] = [];
  readonly alive: boolean[] = [];
  /**
   * Every searchable text of a row, lowercased and newline-joined.
   *
   * Redundant with the columns above, and it earns the duplication: the default substring test
   * is the single hottest operation in the module, and asking one long string whether it
   * contains the needle is several times cheaper than asking five short ones — same characters
   * scanned, a fifth of the call overhead. The per-field columns remain because *scoring* has to
   * know which field matched, and scoring only ever runs on the handful of rows being returned.
   *
   * Joined with `\n`, which no typed query can contain, so a needle cannot straddle two fields.
   */
  readonly haystack: string[] = [];

  /** True once any indexed document carried a body. Drives the body capability declaration. */
  private bodiesSeen = false;
  private liveCount = 0;

  get capacity(): number {
    return this.ids.length;
  }

  get size(): number {
    return this.liveCount;
  }

  get hasBodies(): boolean {
    return this.bodiesSeen;
  }

  has(id: string): boolean {
    return this.rowById.has(id);
  }

  rowOf(id: string): number | undefined {
    return this.rowById.get(id);
  }

  clear(): void {
    this.rowById.clear();
    this.freeRows.length = 0;
    this.childCounts.clear();
    for (const column of this.columns()) column.length = 0;
    this.bodiesSeen = false;
    this.liveCount = 0;
  }

  private columns(): Array<{ length: number }> {
    return [
      this.ids,
      this.paths,
      this.pathsLower,
      this.segments,
      this.titles,
      this.titlesLower,
      this.nodeKinds,
      this.states,
      this.stateCategories,
      this.facets,
      this.facetText,
      this.assignees,
      this.pms,
      this.authors,
      this.objectives,
      this.objectivesLower,
      this.bodies,
      this.bodiesLower,
      this.updatedAt,
      this.archived,
      this.live,
      this.hasProgress,
      this.alive,
      this.haystack,
    ];
  }

  upsert(doc: NodeDoc): void {
    const existing = this.rowById.get(doc.id);
    const row = existing ?? this.freeRows.pop() ?? this.ids.length;

    if (existing !== undefined) {
      this.releaseParent(this.pathsLower[row]!);
    } else {
      this.liveCount += 1;
      this.rowById.set(doc.id, row);
    }

    const pathLower = doc.path.toLowerCase();
    const facetValues: string[] = [];
    for (const values of Object.values(doc.facets)) {
      for (const value of values) facetValues.push(value);
    }
    const body = doc.body ?? '';
    if (body.length > 0) this.bodiesSeen = true;
    const objective = doc.objective ?? '';

    this.ids[row] = doc.id;
    this.paths[row] = doc.path;
    this.pathsLower[row] = pathLower;
    this.segments[row] = pathLower.split('.');
    this.titles[row] = doc.title;
    this.titlesLower[row] = doc.title.toLowerCase();
    this.nodeKinds[row] = doc.nodeKind;
    this.states[row] = doc.state;
    this.stateCategories[row] = doc.stateCategory;
    this.facets[row] = doc.facets;
    this.facetText[row] = facetValues.join(' ').toLowerCase();
    this.assignees[row] = doc.assignee;
    this.pms[row] = doc.pm;
    this.authors[row] = doc.author;
    this.objectives[row] = objective;
    this.objectivesLower[row] = objective.toLowerCase();
    this.bodies[row] = body;
    this.bodiesLower[row] = body.toLowerCase();
    this.updatedAt[row] = doc.updatedAt;
    this.archived[row] = doc.archived;
    this.live[row] = LIVE_SET.has(doc.stateCategory);
    this.hasProgress[row] = doc.hasProgress ?? false;
    this.alive[row] = true;
    this.haystack[row] =
      `${pathLower}\n${this.titlesLower[row]}\n${this.objectivesLower[row]}\n${this.facetText[row]}\n${this.bodiesLower[row]}`;

    this.claimParent(pathLower);
  }

  delete(id: string): boolean {
    const row = this.rowById.get(id);
    if (row === undefined) return false;
    this.releaseParent(this.pathsLower[row]!);
    this.rowById.delete(id);
    this.alive[row] = false;
    // Drop the strings so a tombstoned row cannot pin a deleted node's text in memory.
    this.pathsLower[row] = '';
    this.titlesLower[row] = '';
    this.facetText[row] = '';
    this.objectivesLower[row] = '';
    this.bodiesLower[row] = '';
    this.haystack[row] = '';
    this.freeRows.push(row);
    this.liveCount -= 1;
    return true;
  }

  hasChildren(row: number): boolean {
    return (this.childCounts.get(this.pathsLower[row]!) ?? 0) > 0;
  }

  private claimParent(pathLower: string): void {
    const cut = pathLower.lastIndexOf('.');
    if (cut === -1) return;
    const parent = pathLower.slice(0, cut);
    this.childCounts.set(parent, (this.childCounts.get(parent) ?? 0) + 1);
  }

  private releaseParent(pathLower: string): void {
    const cut = pathLower.lastIndexOf('.');
    if (cut === -1) return;
    const parent = pathLower.slice(0, cut);
    const count = (this.childCounts.get(parent) ?? 0) - 1;
    if (count <= 0) this.childCounts.delete(parent);
    else this.childCounts.set(parent, count);
  }
}
