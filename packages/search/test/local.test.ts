import { beforeEach, describe, expect, it } from 'vitest';
import { LocalNodeProvider } from '../src/local/provider.js';
import { encodeSnapshot } from '../src/local/snapshot.js';
import { parseQueryStrict } from '../src/parse/parse.js';
import { UnsupportedDocumentError } from '../src/types.js';
import { daysAgo, makeDoc, NOW, studioCorpus } from './helpers/corpus.js';

let provider: LocalNodeProvider;

beforeEach(async () => {
  provider = new LocalNodeProvider();
  await provider.index(studioCorpus());
});

/** Paths matched by a query, in rank order. */
function paths(source: string, options: Record<string, unknown> = {}): string[] {
  const { results } = provider.querySync(parseQueryStrict(source), { now: NOW, ...options });
  return results.map((result) => result.path);
}

function pathSet(source: string, options: Record<string, unknown> = {}): Set<string> {
  return new Set(paths(source, options));
}

describe('default substring semantics', () => {
  it('matches a partial word anywhere in a path, not on a word boundary', () => {
    expect(pathSet('inven')).toEqual(
      new Set([
        'Game.Inventory',
        'Game.Inventory.UI',
        'Game.Inventory.UI.IconSet',
        'Game.Inventory.UI.GridLayout',
        'Game.Inventory.Persistence',
      ]),
    );
  });

  it('is case-insensitive by default', () => {
    expect(paths('INVENTORY.UI')).toEqual(paths('inventory.ui'));
    expect(pathSet('COMBATmix')).toEqual(new Set(['Game.Audio.CombatMix']));
  });

  it('ANDs juxtaposed terms', () => {
    expect(pathSet('inven icon')).toEqual(new Set(['Game.Inventory.UI.IconSet']));
  });

  it('matches titles, objectives, and facet values as well as paths', () => {
    expect(pathSet('save and load')).toEqual(new Set(['Game.Inventory.Persistence']));
    expect(pathSet('controller nav')).toEqual(new Set(['Game.Inventory.UI']));
    expect(pathSet('marketing')).toEqual(new Set(['Ops.Release.Steam.StorePage']));
  });

  it('excludes archived nodes unless asked', () => {
    expect(pathSet('vendor')).toEqual(new Set());
    expect(pathSet('vendor', { includeArchived: true })).toEqual(
      new Set(['Ops.Contractors.AudioVendor']),
    );
  });

  it('treats a quoted phrase as literal text including its spaces', () => {
    expect(pathSet('"Combat mix"')).toEqual(new Set(['Game.Audio.CombatMix']));
    expect(pathSet('"Combatmix"')).toEqual(new Set(['Game.Audio.CombatMix']));
    expect(pathSet('"mix Combat"')).toEqual(new Set());
  });
});

describe('boolean structure', () => {
  it('ORs alternatives', () => {
    expect(pathSet('iconset | combatmix')).toEqual(
      new Set(['Game.Inventory.UI.IconSet', 'Game.Audio.CombatMix']),
    );
  });

  it('negates', () => {
    expect(pathSet('inven -ui')).toEqual(new Set(['Game.Inventory', 'Game.Inventory.Persistence']));
  });

  it('respects grouping', () => {
    expect(pathSet('in:Game (iconset | persistence)')).toEqual(
      new Set(['Game.Inventory.UI.IconSet', 'Game.Inventory.Persistence']),
    );
  });
});

describe('regex', () => {
  it('runs a real JavaScript RegExp, case-sensitively by default', () => {
    expect(pathSet('/HUD/')).toEqual(new Set(['Game.Combat.HUD']));
    expect(pathSet('/hud/')).toEqual(new Set());
    expect(pathSet('/hud/i')).toEqual(new Set(['Game.Combat.HUD']));
  });

  it('supports the asset-naming example from the design doc', () => {
    expect(pathSet('/\\bFX_[A-Z]{2,}_\\d{3}\\b/')).toEqual(new Set(['Tech.Build.UIPacker']));
  });

  it('supports lookahead, which is the whole point of keeping this client-side', () => {
    expect(pathSet('/^Game\\.(?!Inventory)/')).toEqual(
      new Set(['Game.Combat.HUD', 'Game.Combat.Melee.HitReaction', 'Game.Audio.CombatMix']),
    );
  });

  it('combines with filters', () => {
    expect(pathSet('/^Game\\./ is:blocked')).toEqual(
      new Set(['Game.Inventory.Persistence', 'Game.Audio.CombatMix']),
    );
  });
});

describe('path globs', () => {
  it('`**` spans segments and includes the subtree root', () => {
    expect(pathSet('path:Game.Inventory.**')).toEqual(
      new Set([
        'Game.Inventory',
        'Game.Inventory.UI',
        'Game.Inventory.UI.IconSet',
        'Game.Inventory.UI.GridLayout',
        'Game.Inventory.Persistence',
      ]),
    );
  });

  it('`*` stays within one segment', () => {
    expect(pathSet('path:Game.*.UI')).toEqual(new Set(['Game.Inventory.UI']));
    expect(pathSet('path:Game.*')).toEqual(new Set(['Game.Inventory']));
  });

  it('matches a partial segment', () => {
    expect(pathSet('path:Tech.Build.UI*')).toEqual(new Set(['Tech.Build.UIPacker']));
  });

  it('`**` in the middle matches zero or more segments', () => {
    expect(pathSet('path:Game.**.UI')).toEqual(new Set(['Game.Inventory.UI']));
    expect(pathSet('path:**.HitReaction')).toEqual(new Set(['Game.Combat.Melee.HitReaction']));
  });

  it('is case-insensitive, because path casing is a convention and not a rule', () => {
    expect(pathSet('path:game.inventory.**')).toEqual(pathSet('path:Game.Inventory.**'));
  });
});

describe('the two state filters', () => {
  it('`state:` matches the literal, user-defined workflow state', () => {
    expect(pathSet('state:awaiting_vo')).toEqual(new Set(['Game.Audio.CombatMix']));
    expect(pathSet('state:blockout')).toEqual(new Set(['Game.Combat.Melee.HitReaction']));
    // A state key from someone else's workflow simply does not match; it is not an error.
    expect(pathSet('state:idea')).toEqual(new Set());
  });

  it('`is:` matches the fixed category every state rolls up to', () => {
    expect(pathSet('is:blocked')).toEqual(
      new Set(['Game.Inventory.Persistence', 'Game.Audio.CombatMix']),
    );
    expect(pathSet('is:done')).toEqual(new Set(['Game.Inventory.UI.GridLayout', 'Tech.Build.CI']));
    expect(pathSet('is:dropped')).toEqual(new Set(['Ops.Release.Steam.StorePage']));
  });

  it('the two are independent: `blockout` is an active state, not an open one', () => {
    expect(pathSet('state:blockout is:active')).toEqual(new Set(['Game.Combat.Melee.HitReaction']));
    expect(pathSet('state:blockout is:open')).toEqual(new Set());
  });

  it('`is:live` spans every category that has not left the board', () => {
    const live = pathSet('is:live');
    expect(live.has('Game.Inventory.UI')).toBe(true);
    expect(live.has('Game.Audio.CombatMix')).toBe(true);
    expect(live.has('Tech.Build.CI')).toBe(false);
    expect(live.has('Ops.Release.Steam.StorePage')).toBe(false);
  });

  it('`-state:` excludes one literal state without touching the others', () => {
    expect(pathSet('facet:discipline=eng -state:approved')).toEqual(
      new Set(['Game.Inventory.Persistence']),
    );
  });
});

describe('the remaining filters', () => {
  it('facet equality and existence', () => {
    expect(pathSet('facet:discipline=art')).toEqual(new Set(['Game.Inventory.UI.IconSet']));
    expect(pathSet('facet:system=ui')).toEqual(
      new Set(['Game.Inventory.UI', 'Game.Inventory.UI.IconSet', 'Game.Combat.HUD']),
    );
    expect(pathSet('facet:risk')).toEqual(new Set(['Game.Inventory.Persistence']));
    // A multi-valued facet matches on any of its values.
    expect(pathSet('facet:discipline=design')).toEqual(new Set(['Game.Inventory.UI.GridLayout']));
  });

  it('subtree containment includes the root of the subtree', () => {
    expect(pathSet('in:Game.Inventory.UI')).toEqual(
      new Set(['Game.Inventory.UI', 'Game.Inventory.UI.IconSet', 'Game.Inventory.UI.GridLayout']),
    );
  });

  it('pm, the twin of assignee', () => {
    expect(pathSet('pm:nate')).toEqual(new Set(['Game.Inventory.UI']));
    expect(pathSet('pm:casey')).toEqual(new Set(['Game.Inventory.UI.IconSet']));
    // Owner and PM are independent: the same node can have one, the other, or both.
    expect(pathSet('assignee:dana pm:casey')).toEqual(new Set(['Game.Inventory.UI.IconSet']));
    expect(pathSet('has:pm')).toEqual(new Set(['Game.Inventory.UI', 'Game.Inventory.UI.IconSet']));
  });

  it('from, assignee, and kind', () => {
    expect(pathSet('from:nate')).toEqual(
      new Set(['Game.Inventory.UI', 'Tech.Pipeline.AssetImport', 'Meta.Lattice.SearchModule']),
    );
    expect(pathSet('assignee:dana')).toEqual(
      new Set(['Game.Inventory.UI', 'Game.Inventory.UI.IconSet']),
    );
    expect(pathSet('kind:area')).toEqual(new Set(['Game', 'Game.Inventory']));
  });

  it('has: existence checks', () => {
    expect(pathSet('has:assignee')).toEqual(
      new Set(['Game.Inventory.UI', 'Game.Inventory.UI.IconSet', 'Game.Audio.CombatMix']),
    );
    expect(pathSet('has:progress')).toEqual(new Set(['Game.Inventory.UI']));
    expect(pathSet('is:blocked has:assignee')).toEqual(new Set(['Game.Audio.CombatMix']));
  });

  it('has:children is derived from the paths and stays correct after a delete', async () => {
    expect(pathSet('in:Game.Inventory.UI has:children')).toEqual(new Set(['Game.Inventory.UI']));
    await provider.delete(
      provider
        .querySync(parseQueryStrict('path:Game.Inventory.UI.**'), { now: NOW })
        .results.filter((result) => result.path !== 'Game.Inventory.UI')
        .map((result) => result.id),
    );
    expect(pathSet('in:Game.Inventory.UI has:children')).toEqual(new Set());
  });

  it('date bounds', () => {
    expect(pathSet('in:Game after:2026-08-08')).toEqual(new Set(['Game.Inventory.UI']));
    // `has:archived` still needs `includeArchived`: the archived filter runs before the query,
    // so that the common case never pays for it.
    expect(pathSet('in:Ops before:2026-06-01 has:archived', { includeArchived: true })).toEqual(
      new Set(['Ops.Contractors.AudioVendor']),
    );
  });

  it('title, objective, and body scoping', () => {
    expect(pathSet('title:grid')).toEqual(new Set(['Game.Inventory.UI.GridLayout']));
    expect(pathSet('objective:atlases')).toEqual(new Set(['Tech.Build.UIPacker']));
  });
});

describe('clauses this provider cannot answer', () => {
  it('declares has:blocker rather than guessing, and returns a superset', () => {
    const { results, unsupported } = provider.querySync(
      parseQueryStrict('in:Game.Inventory has:blocker'),
      { now: NOW },
    );
    expect(unsupported).toEqual([{ op: 'field', field: 'has', cmp: 'exists', value: 'blocker' }]);
    expect(results.length).toBeGreaterThan(0);
  });

  it('declares body clauses when the snapshot carried no bodies', () => {
    const { unsupported } = provider.querySync(parseQueryStrict('body:ringbuffer'), { now: NOW });
    expect(unsupported).toHaveLength(1);
    expect(provider.capabilities().has('field:body')).toBe(false);
  });

  it('answers body clauses when a caller did supply bodies', async () => {
    const withBodies = new LocalNodeProvider();
    await withBodies.index([
      makeDoc({ path: 'Tech.Notes', body: 'we chose a ring buffer for the audio thread' }),
      makeDoc({ path: 'Tech.Other', body: 'nothing to see' }),
    ]);
    expect(withBodies.capabilities().has('field:body')).toBe(true);
    const { results, unsupported } = withBodies.querySync(parseQueryStrict('body:"ring buffer"'), {
      now: NOW,
    });
    expect(unsupported).toEqual([]);
    expect(results.map((result) => result.path)).toEqual(['Tech.Notes']);
  });

  /**
   * `lens:` is the clause that must never turn a keystroke into a round trip (M4).
   *
   * The in-memory index has no connection to anything, so it declares the clause and passes it
   * through — a superset, plus a note the palette renders — rather than fetching the lens or
   * matching on the reference as text. Both alternatives are worse: one is slow on every
   * keystroke, the other is confidently wrong.
   */
  it('declares a lens: reference rather than fetching or guessing', () => {
    const { results, unsupported } = provider.querySync(
      parseQueryStrict('in:Game.Inventory lens:Lens.UI'),
      { now: NOW },
    );
    expect(unsupported).toEqual([{ op: 'field', field: 'lens', cmp: 'eq', value: 'Lens.UI' }]);
    // A superset of the answer, never an empty list dressed up as one.
    expect(results.length).toBeGreaterThan(0);
    expect(pathSet('in:Game.Inventory')).toEqual(new Set(results.map((r) => r.path)));
  });

  it('treats message-only clauses as false for nodes rather than unsupported', () => {
    expect(pathSet('is:system')).toEqual(new Set());
    expect(pathSet('has:decision')).toEqual(new Set());
  });

  /**
   * Negating one of them still widens, and still declares.
   *
   * The failure this pins is a confident empty answer: an unsupported clause passes through as
   * "matches everything", and a `not` that inverted it turned that into "matches nothing", so
   * `-lens:Lens.UI` returned zero rows while the palette said the clause had not been applied.
   * A superset is the honest answer in both polarities.
   */
  describe('under a negation', () => {
    const cases: [label: string, source: string][] = [
      ['lens:', 'in:Game.Inventory -lens:Lens.UI'],
      ['has:blocker', 'in:Game.Inventory -has:blocker'],
      ['body:', 'in:Game.Inventory -body:ringbuffer'],
    ];

    for (const [label, source] of cases) {
      it(`passes -${label} through instead of matching nothing`, () => {
        const { results, unsupported } = provider.querySync(parseQueryStrict(source), { now: NOW });

        // Still declared, so the palette can annotate the query. The declaration is what makes
        // the superset legible rather than mysterious.
        expect(unsupported).toHaveLength(1);
        // And the superset is exactly the rest of the query, not the empty set.
        expect(new Set(results.map((result) => result.path))).toEqual(pathSet('in:Game.Inventory'));
        expect(results.length).toBeGreaterThan(0);
      });
    }

    it('passes a whole negated group through when any part of it is unsupported', () => {
      // `NOT (unsupported AND supported)` is not `NOT supported`: compiling the group drops the
      // unsupported half, and negating what is left is NARROWER than the truth, which would hide
      // rows that really do match. Widening the whole `not` is the only sound answer.
      const { results, unsupported } = provider.querySync(
        parseQueryStrict('in:Game.Inventory -(lens:Lens.UI title:grid)'),
        { now: NOW },
      );
      expect(unsupported).toHaveLength(1);
      expect(new Set(results.map((result) => result.path))).toEqual(pathSet('in:Game.Inventory'));
    });

    it('still negates a clause it can actually evaluate', () => {
      // The fix must not make every `not` a no-op. Nothing was declared here, so the inversion
      // happens exactly as before.
      const { results, unsupported } = provider.querySync(
        parseQueryStrict('in:Game.Inventory -title:grid'),
        { now: NOW },
      );
      expect(unsupported).toEqual([]);
      expect(results.map((result) => result.path)).not.toContain('Game.Inventory.UI.GridLayout');
      expect(results.length).toBeGreaterThan(0);
    });
  });
});

describe('writing', () => {
  it('rejects a document of the wrong kind', async () => {
    await expect(
      provider.upsert([
        {
          kind: 'message',
          id: 'm1',
          channelId: 'c1',
          path: 'Game',
          title: 'Game',
          text: 'hello',
          author: 'nate',
          messageClass: 'user',
          isDecision: false,
          hasThread: false,
          createdAt: NOW,
          pm: null,
          state: 'todo',
          stateCategory: 'open',
          nodeKind: 'area',
          facets: {},
          assignee: null,
          objective: null,
          archived: false,
          hasChildren: false,
          hasBlocker: false,
          hasProgress: false,
        },
      ]),
    ).rejects.toThrow(UnsupportedDocumentError);
  });

  it('replaces a document in place on upsert', async () => {
    const before = provider.size;
    const [doc] = studioCorpus();
    await provider.upsert([{ ...doc!, title: 'Renamed' }]);
    expect(provider.size).toBe(before);
    expect(pathSet('renamed')).toEqual(new Set(['Game']));
  });
});

describe('the async iterable surface', () => {
  it('batches results and marks the last batch exhausted', async () => {
    const batches = [];
    for await (const batch of provider.query(parseQueryStrict('inven'), {
      now: NOW,
      batchSize: 2,
    })) {
      batches.push(batch);
    }
    expect(batches.map((batch) => batch.results.length)).toEqual([2, 2, 1]);
    expect(batches.map((batch) => batch.exhausted)).toEqual([false, false, true]);
    expect(batches.every((batch) => batch.providerId === 'nodes-local')).toBe(true);
  });

  it('yields one exhausted empty batch when nothing matches', async () => {
    const batches = [];
    for await (const batch of provider.query(parseQueryStrict('nothingmatchesthis'))) {
      batches.push(batch);
    }
    expect(batches).toHaveLength(1);
    expect(batches[0]!.results).toEqual([]);
    expect(batches[0]!.exhausted).toBe(true);
  });
});

describe('snapshot loading', () => {
  it('adopts the snapshot version and corpus', () => {
    const fresh = new LocalNodeProvider();
    fresh.loadSnapshot(encodeSnapshot(studioCorpus(), 4711n));
    expect(fresh.version).toBe(4711n);
    expect(fresh.size).toBe(studioCorpus().length);
  });

  it('rejects a malformed snapshot instead of half-loading it', () => {
    const snapshot = encodeSnapshot(studioCorpus(), 1n);
    snapshot.columns.title.pop();
    expect(() => new LocalNodeProvider().loadSnapshot(snapshot)).toThrow();
  });
});

describe('incremental updates', () => {
  it('applies a delta by prevSeq without rebuilding, and moves the version', () => {
    provider.loadSnapshot(encodeSnapshot(studioCorpus(), 100n));
    const moved = makeDoc({
      id: '00000000-0000-4000-8000-000000000003',
      path: 'Game.Loadout.UI',
      title: 'Loadout UI',
      updatedAt: daysAgo(0),
    });

    expect(
      provider.applyDelta({
        seq: '104',
        prevSeq: '100',
        upserts: [
          {
            id: moved.id,
            path: moved.path,
            title: moved.title,
            kind: moved.nodeKind,
            state: moved.state,
            stateCategory: moved.stateCategory,
            facets: {},
            assignee: null,
            pm: null,
            author: null,
            objective: null,
            updatedAt: moved.updatedAt,
            archived: false,
          },
        ],
        deletes: [],
      }),
    ).toBe('applied');

    expect(provider.version).toBe(104n);
    expect(pathSet('Loadout')).toEqual(new Set(['Game.Loadout.UI']));
    // The old path is gone: the row was rewritten in place, not duplicated.
    expect(paths('path:Game.Inventory.UI').includes('Game.Inventory.UI')).toBe(false);
  });

  it('tolerates a gap in seq numbers, because event.seq is monotonic but not gapless', () => {
    provider.loadSnapshot(encodeSnapshot(studioCorpus(), 100n));
    expect(provider.applyDelta({ seq: '250', prevSeq: '100', upserts: [], deletes: [] })).toBe(
      'applied',
    );
    expect(provider.version).toBe(250n);
  });

  it('reports a gap when prevSeq is ahead of the index', () => {
    provider.loadSnapshot(encodeSnapshot(studioCorpus(), 100n));
    expect(provider.applyDelta({ seq: '120', prevSeq: '110', upserts: [], deletes: [] })).toBe(
      'gap',
    );
    expect(provider.version).toBe(100n);
  });

  it('ignores a redelivered delta', () => {
    provider.loadSnapshot(encodeSnapshot(studioCorpus(), 100n));
    const delta = { seq: '101', prevSeq: '100', upserts: [], deletes: [] };
    expect(provider.applyDelta(delta)).toBe('applied');
    expect(provider.applyDelta(delta)).toBe('stale');
    expect(provider.version).toBe(101n);
  });

  it('applies deletes and frees the row for reuse', () => {
    provider.loadSnapshot(encodeSnapshot(studioCorpus(), 100n));
    const target = provider.querySync(parseQueryStrict('path:Game.Combat.HUD'), { now: NOW })
      .results[0]!;
    const before = provider.size;

    expect(
      provider.applyDelta({ seq: '101', prevSeq: '100', upserts: [], deletes: [target.id] }),
    ).toBe('applied');
    expect(provider.size).toBe(before - 1);
    expect(pathSet('HUD')).toEqual(new Set());

    const replacement = makeDoc({ path: 'Game.Combat.Reticle' });
    expect(
      provider.applyDelta({
        seq: '102',
        prevSeq: '101',
        upserts: [
          {
            id: replacement.id,
            path: replacement.path,
            title: replacement.title,
            kind: replacement.nodeKind,
            state: replacement.state,
            stateCategory: replacement.stateCategory,
            facets: {},
            assignee: null,
            pm: null,
            author: null,
            objective: null,
            updatedAt: replacement.updatedAt,
            archived: false,
          },
        ],
        deletes: [],
      }),
    ).toBe('applied');
    expect(provider.size).toBe(before);
    expect(pathSet('Reticle')).toEqual(new Set(['Game.Combat.Reticle']));
  });
});
