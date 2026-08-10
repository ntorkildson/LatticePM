import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ensurePrincipal } from '@lattice/core';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { parseQuery } from '../src/search/parse.js';
import { createMcpHarness, resultJson, resultText, type McpHarness } from './helpers/harness.js';
import { seedStudioTree } from './helpers/fixture.js';

/**
 * The `search` tool speaks the documented query language (§6.4) and nothing else.
 *
 * The behaviour under test that matters most is the refusal: this M1 provider evaluates a subset,
 * and a clause it cannot evaluate must come back as an error naming the clause, never as a
 * quietly narrower result set. An agent cannot see that an answer is wrong, so a search surface
 * that guesses is worse than one that says no.
 */
describe('search', () => {
  let harness: McpHarness;
  let client: Client;

  beforeAll(async () => {
    harness = await createMcpHarness();
  });

  afterAll(async () => {
    await harness.close();
  });

  beforeEach(async () => {
    await harness.reset();
    const dana = await ensurePrincipal(harness.db, {
      kind: 'human',
      handle: 'dana',
      displayName: 'Dana',
    });
    await seedStudioTree(harness.service, harness.nate, dana);
    client = await harness.connectAs(harness.agent);
  });

  const paths = async (q: string, extra: Record<string, unknown> = {}): Promise<string[]> => {
    const text = resultText(await client.callTool({ name: 'search', arguments: { q, ...extra } }));
    return text
      .split('\n')
      .filter((line) => !line.startsWith('--') && !line.startsWith('no matches'))
      .map((line) => line.split('  ')[0] as string);
  };

  it('defaults to literal case-insensitive substring, not word search', async () => {
    // §6.4's headline property: `inven` matches `Inventory`. A stemmed tokeniser would not.
    expect(await paths('inven')).toEqual([
      'Game.Inventory',
      'Game.Inventory.Persistence',
      'Game.Inventory.UI',
      'Game.Inventory.UI.ControllerNav',
      'Game.Inventory.UI.DragDrop',
      'Game.Inventory.UI.IconSet',
    ]);
  });

  it('ANDs terms and negates with -', async () => {
    // `drag` matches DragDrop by path, and UI by its objective ("drag-drop"): the substring
    // runs over path, title, and objective, which is what makes an objective worth writing.
    expect(await paths('inven drag')).toEqual(['Game.Inventory.UI', 'Game.Inventory.UI.DragDrop']);
    // Negation is over the same three fields, so `-ui` also excludes anything whose *path*
    // passes through UI. Literal means literal.
    expect(await paths('inven -ui')).toEqual(['Game.Inventory', 'Game.Inventory.Persistence']);
  });

  it('resolves field filters against structured columns', async () => {
    expect(await paths('facet:system=ui')).toEqual(['Game.Inventory.UI']);
    expect(await paths('facet:discipline=art')).toEqual(['Game.Inventory.UI.IconSet']);
    expect(await paths('kind:area')).toEqual(['Game', 'Tech', 'Tech.Pipeline']);
    expect(await paths('assignee:dana')).toEqual([
      'Game.Inventory.UI',
      'Game.Inventory.UI.DragDrop',
    ]);
    expect(await paths('state:blocked')).toEqual(['Game.Inventory.UI.DragDrop']);
    expect(await paths('has:blockers')).toEqual(['Game.Inventory.UI']);
  });

  it('treats is:open as "not done and not dropped", per §6.4', async () => {
    const open = await paths('in:Game.Inventory is:open');
    expect(open).toContain('Game.Inventory.UI.DragDrop'); // blocked is still open work
    expect(open).toContain('Game.Inventory.Persistence');
    expect(open).not.toContain('Game.Inventory.UI.IconSet'); // done
  });

  it('globs paths: * is one segment, ** is any depth', async () => {
    expect(await paths('path:Game.*.UI')).toEqual(['Game.Inventory.UI']);
    expect(await paths('path:Game.Inventory.**')).toEqual([
      'Game.Inventory',
      'Game.Inventory.Persistence',
      'Game.Inventory.UI',
      'Game.Inventory.UI.ControllerNav',
      'Game.Inventory.UI.DragDrop',
      'Game.Inventory.UI.IconSet',
    ]);
    // A wildcard-free path: means the subtree, which is what an agent that types it wants.
    expect(await paths('path:Tech.Pipeline')).toEqual([
      'Tech.Pipeline',
      'Tech.Pipeline.AssetImport',
      'Tech.Pipeline.Retired',
    ]);
  });

  it('reports the total and a cursor when a page is not the whole answer', async () => {
    const text = resultText(
      await client.callTool({ name: 'search', arguments: { q: 'inven', limit: 2 } }),
    );
    expect(text).toContain('-- 2 of 6 via nodes-core');
    expect(text).toContain('cursor: 2');

    const next = resultText(
      await client.callTool({ name: 'search', arguments: { q: 'inven', limit: 2, cursor: '2' } }),
    );
    expect(next).toContain('Game.Inventory.UI');
  });

  it('refuses a clause it cannot evaluate instead of returning a narrower answer', async () => {
    for (const [q, clause] of [
      ['/FX_[A-Z]+/', '/regex/'],
      ['inven | combat', '| (or)'],
      ['has:decision', 'has:decision'],
      ['from:nate', 'from:'],
      ['after:2026-07-01', 'after:'],
    ] as const) {
      const result = await client.callTool({ name: 'search', arguments: { q } });
      expect(result.isError, q).toBe(true);
      const error = resultJson(result);
      expect(error.error).toBe('unsupported_query');
      expect(error.unsupported).toContain(clause);
      // The refusal names what the provider *can* do, so the agent can rewrite the query.
      expect((error.supported as string[]).length).toBeGreaterThan(0);
    }
  });

  it('says "no matches" distinctly from "no provider"', async () => {
    const text = resultText(
      await client.callTool({ name: 'search', arguments: { q: 'nothingmatchesthis' } }),
    );
    expect(text).toContain('no matches');
    expect(text).toContain('nodes-core');
  });

  it('parses the language into the shared AST, independent of any provider', () => {
    // The parser is faithful to §6.4 even where this provider is not: the AST is the contract
    // between the language and whichever engine is mounted.
    expect(parseQuery('inven ui')).toEqual({
      op: 'and',
      terms: [
        { op: 'substr', value: 'inven', ci: true },
        { op: 'substr', value: 'ui', ci: true },
      ],
    });
    expect(parseQuery('"drop shadow"')).toEqual({ op: 'phrase', value: 'drop shadow' });
    expect(parseQuery('-state:done')).toEqual({
      op: 'not',
      term: { op: 'field', field: 'state', cmp: '=', value: 'done' },
    });
    expect(parseQuery('/CL\\s*\\d{6,}/')).toEqual({
      op: 'regex',
      source: 'CL\\s*\\d{6,}',
      flags: '',
    });
    expect(parseQuery('a b | c')).toEqual({
      op: 'or',
      terms: [
        {
          op: 'and',
          terms: [
            { op: 'substr', value: 'a', ci: true },
            { op: 'substr', value: 'b', ci: true },
          ],
        },
        { op: 'substr', value: 'c', ci: true },
      ],
    });
    expect(parseQuery('path:Game.*.UI')).toEqual({
      op: 'glob',
      field: 'path',
      pattern: 'Game.*.UI',
    });
  });
});
