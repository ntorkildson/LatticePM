import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ensurePrincipal } from '@lattice/core';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { createMcpHarness, resultJson, resultText, type McpHarness } from './helpers/harness.js';
import { seedStudioTree } from './helpers/fixture.js';

/**
 * The `search` tool speaks the documented query language (§6.4) and nothing else.
 *
 * "Nothing else" is the point of this file. The MCP layer shipped with its own interim parser
 * while `@lattice/search` was on another branch, and the two had already drifted on `is:open`
 * by the time they met. There is now one parser, one AST, one matcher and one ranking, all from
 * `@lattice/search`, and these tests assert the *shared* semantics — the same answers a human
 * gets from the search box for the same string.
 *
 * The second behaviour under test is refusal. This engine evaluates a large subset and a clause
 * it cannot evaluate must come back as an error naming the clause, never as a quietly wider or
 * narrower result set. An agent cannot see that an answer is wrong, so a search surface that
 * guesses is worse than one that says no.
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

  /**
   * The paths a query returns, sorted.
   *
   * Sorted, because the mounted engine ranks (§6.5) and the ranking is not the subject of these
   * tests — `packages/search` owns it and tests it. What is under test here is *membership*:
   * which nodes a query does and does not select.
   */
  const paths = async (q: string, extra: Record<string, unknown> = {}): Promise<string[]> => {
    const text = resultText(await client.callTool({ name: 'search', arguments: { q, ...extra } }));
    return text
      .split('\n')
      .filter((line) => !line.startsWith('--') && !line.startsWith('no matches'))
      .map((line) => line.split('  ')[0] as string)
      .sort();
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

  it('ANDs terms, ORs with |, and negates with -', async () => {
    // `drag` matches DragDrop by path, and UI by its objective ("drag-drop"): the substring
    // runs over path, title, objective, and facet values, which is what makes an objective
    // worth writing.
    expect(await paths('inven drag')).toEqual(['Game.Inventory.UI', 'Game.Inventory.UI.DragDrop']);
    // Negation is over the same fields, so `-ui` also excludes anything whose *path* passes
    // through UI. Literal means literal.
    expect(await paths('inven -ui')).toEqual(['Game.Inventory', 'Game.Inventory.Persistence']);
    // `|` binds looser than the implicit AND, and it is evaluated rather than refused: the
    // interim provider this replaced could not do disjunction at all.
    expect(await paths('iconset | assetimport')).toEqual([
      'Game.Inventory.UI.IconSet',
      'Tech.Pipeline.AssetImport',
    ]);
  });

  it('runs real JavaScript regular expressions', async () => {
    // Not translated into Postgres POSIX, which is a different language. This is the whole
    // reason node search runs over an in-memory index rather than in SQL (§6.2).
    expect(await paths('/(?:Drag|Icon)[A-Z]/')).toEqual([
      'Game.Inventory.UI.DragDrop',
      'Game.Inventory.UI.IconSet',
    ]);
  });

  it('resolves field filters against structured columns', async () => {
    // Facets are matched against the *resolved* set, so a tag on `Game.Inventory.UI` selects the
    // three tasks beneath it as well (§12, migration 0007). Nothing in this server knows that:
    // the corpus projects `node.facets_resolved`, the database keeps it right, and MCP gets
    // inheritance without a line of code — which is the point of resolving it in one place.
    expect(await paths('facet:system=ui')).toEqual([
      'Game.Inventory.UI',
      'Game.Inventory.UI.ControllerNav',
      'Game.Inventory.UI.DragDrop',
      'Game.Inventory.UI.IconSet',
    ]);
    // `IconSet` is a leaf, so a tag on it selects it alone. Inheritance has a direction.
    expect(await paths('facet:discipline=art')).toEqual(['Game.Inventory.UI.IconSet']);
    expect(await paths('facet:milestone')).toEqual([
      'Game.Inventory.UI',
      'Game.Inventory.UI.ControllerNav',
      'Game.Inventory.UI.DragDrop',
      'Game.Inventory.UI.IconSet',
    ]);
    expect(await paths('kind:area')).toEqual(['Game', 'Tech', 'Tech.Pipeline']);
    expect(await paths('assignee:dana')).toEqual([
      'Game.Inventory.UI',
      'Game.Inventory.UI.DragDrop',
    ]);
    expect(await paths('has:assignee has:objective')).toEqual(['Game.Inventory.UI']);
    // `from:` is the creating principal for a node. The interim provider refused this one.
    expect((await paths('from:nate kind:area')).length).toBe(3);
  });

  it('reads is:open as the open category, and is:live as "not done, not dropped"', async () => {
    // THE RECONCILIATION. `is:open` is one of the five fixed categories and means exactly that
    // category: filed, not started. It is not a synonym for "unfinished" — the union of open,
    // active and blocked is `is:live`, defined once in `@lattice/schema` as `LIVE_CATEGORIES`.
    //
    // The MCP layer shipped reading `is:open` as "not done and not dropped" while the search
    // module, the HTTP server, the docs and the README read it as the category. Two answers to
    // one string is what the "one search module" rule exists to prevent, and this test is the
    // record of which answer won.
    expect(await paths('in:Game.Inventory is:open')).toEqual(['Game.Inventory.Persistence']);

    expect(await paths('in:Game.Inventory is:live')).toEqual([
      'Game.Inventory',
      'Game.Inventory.Persistence',
      'Game.Inventory.UI',
      'Game.Inventory.UI.ControllerNav',
      'Game.Inventory.UI.DragDrop', // blocked is live work: it is not done, it is stuck
    ]);

    expect(await paths('in:Game.Inventory is:closed')).toEqual(['Game.Inventory.UI.IconSet']);
    expect(await paths('is:blocked')).toEqual(['Game.Inventory.UI.DragDrop']);
    expect(await paths('is:done')).toEqual(['Game.Inventory.UI.IconSet', 'Tech.Pipeline.Retired']);
  });

  it('keeps state: literal and is: categorical, so a studio can name a state anything', async () => {
    // `bug` is bound to the engineering workflow, whose done state is spelled `merged`.
    await harness.service.createNode(harness.nate, {
      parent: { path: 'Tech.Pipeline' },
      title: 'ImportCrash',
      kind: 'bug',
    });
    await harness.service.setState(harness.nate, {
      node: { path: 'Tech.Pipeline.ImportCrash' },
      state: 'merged',
    });

    // `state:` is compared as typed and never checked against a list, because states are rows
    // the studio writes. `state:done` is the *basic* workflow's key, not the category.
    expect(await paths('state:merged')).toEqual(['Tech.Pipeline.ImportCrash']);
    expect(await paths('state:done')).toEqual([
      'Game.Inventory.UI.IconSet',
      'Tech.Pipeline.Retired',
    ]);

    // The category is what crosses workflows, and it is spelled `is:`.
    expect(await paths('is:done')).toEqual([
      'Game.Inventory.UI.IconSet',
      'Tech.Pipeline.ImportCrash',
      'Tech.Pipeline.Retired',
    ]);
  });

  it('globs paths with path:, and takes a subtree with in:', async () => {
    expect(await paths('path:Game.*.UI')).toEqual(['Game.Inventory.UI']);
    expect(await paths('path:Game.Inventory.**')).toEqual([
      'Game.Inventory',
      'Game.Inventory.Persistence',
      'Game.Inventory.UI',
      'Game.Inventory.UI.ControllerNav',
      'Game.Inventory.UI.DragDrop',
      'Game.Inventory.UI.IconSet',
    ]);

    // A wildcard-free `path:` is a substring of the whole path — it does not have to line up
    // with a segment boundary. The subtree operator is `in:`, and keeping the two distinct is
    // what makes both reachable; the interim MCP parser collapsed `path:` onto `in:` and lost
    // the substring reading entirely.
    expect(await paths('path:Contro')).toEqual(['Game.Inventory.UI.ControllerNav']);
    expect(await paths('path:Tech.Pipeline')).toEqual([
      'Tech.Pipeline',
      'Tech.Pipeline.AssetImport',
      'Tech.Pipeline.Retired',
    ]);
    expect(await paths('in:Tech.Pipeline')).toEqual([
      'Tech.Pipeline',
      'Tech.Pipeline.AssetImport',
      'Tech.Pipeline.Retired',
    ]);
    // `in:` takes a path and refuses a glob, naming the filter that takes one.
    const globbed = await client.callTool({ name: 'search', arguments: { q: 'in:Game.*' } });
    expect(globbed.isError).toBe(true);
    expect(resultJson(globbed).error).toBe('invalid_query');
  });

  it('reports the total and a cursor when a page is not the whole answer', async () => {
    const first = resultText(
      await client.callTool({ name: 'search', arguments: { q: 'inven', limit: 2 } }),
    );
    expect(first).toContain('-- 2 of 6 via nodes-local');
    expect(first).toContain('cursor: 2');

    const rest = resultText(
      await client.callTool({ name: 'search', arguments: { q: 'inven', limit: 4, cursor: '2' } }),
    );
    expect(rest).toContain('-- 4 of 6 via nodes-local');
    // The last page says so by omitting the cursor rather than by returning one that is empty.
    expect(rest).not.toContain('cursor:');

    const seen = [...first.split('\n'), ...rest.split('\n')]
      .filter((line) => !line.startsWith('--'))
      .map((line) => line.split('  ')[0]);
    expect(seen.sort()).toEqual(await paths('inven'));
  });

  it('refuses a clause the engine cannot evaluate instead of answering a wider query', async () => {
    // Node bodies are not part of the corpus (§6.3) and `blocks` edges are not either. The
    // engine declares both rather than matching nothing and looking authoritative.
    for (const [q, clause] of [
      ['body:ringbuffer', 'body:ringbuffer'],
      ['has:body', 'has:body'],
      ['in:Game.Inventory has:blocker', 'has:blocker'],
    ] as const) {
      const result = await client.callTool({ name: 'search', arguments: { q } });
      expect(result.isError, q).toBe(true);
      const error = resultJson(result);
      expect(error.error).toBe('unsupported_query');
      expect(error.unsupported).toContain(clause);
      expect(error.providers).toEqual(['nodes-local']);
    }
  });

  it('refuses a term it could not parse rather than dropping it', async () => {
    // A dropped term widens the query, and a wider answer looks exactly like a correct one.
    // `has:blockers` is the plural the interim parser accepted; the language spells it
    // `has:blocker`, and saying so is more useful than silently ignoring the filter.
    for (const q of ['is:nope', 'has:blockers', 'after:soon']) {
      const result = await client.callTool({ name: 'search', arguments: { q } });
      expect(result.isError, q).toBe(true);
      const error = resultJson(result);
      expect(error.error, q).toBe('invalid_query');
      expect((error.errors as unknown[]).length).toBeGreaterThan(0);
    }
  });

  it('says "no matches" distinctly from "no engine"', async () => {
    const text = resultText(
      await client.callTool({ name: 'search', arguments: { q: 'nothingmatchesthis' } }),
    );
    expect(text).toContain('no matches');
    expect(text).toContain('nodes-local');
  });

  it('excludes archived work unless asked, because that is what the language says', async () => {
    await harness.service.archiveNode(harness.nate, {
      node: { path: 'Tech.Pipeline.Retired' },
    });
    expect(await paths('retired')).toEqual([]);
    expect(await paths('retired', { includeArchived: true })).toEqual(['Tech.Pipeline.Retired']);
    expect(await paths('is:archived', { includeArchived: true })).toEqual([
      'Tech.Pipeline.Retired',
    ]);
  });

  it('sees a node the same session just created', async () => {
    // The index is in memory, which is only safe because the corpus is re-read on every query.
    // An agent that files a task and then searches for it must find it; a stale index is a
    // failure an agent has no way to notice.
    await client.callTool({
      name: 'node_create',
      arguments: { parent: 'Game.Inventory', title: 'Stacking', kind: 'task' },
    });
    expect(await paths('stacking')).toEqual(['Game.Inventory.Stacking']);
  });
});
