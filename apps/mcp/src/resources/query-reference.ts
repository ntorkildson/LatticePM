import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpDeps } from '../deps.js';

/**
 * `lattice://query-reference` — the query language, §6.4.
 *
 * One language for the search box, lens definitions, `GET /search`, and the `search` tool. An
 * agent that reads this writes `facet:discipline=art in:Game.Inventory` instead of guessing, and
 * a human can paste the same string into the UI and see the same list.
 *
 * The last section is generated from the mounted provider rather than written down, because
 * "which parts work today" is a property of the deployment and a stale answer to it is worse
 * than none.
 */

const REFERENCE = `# Lattice query language

Used by the search box, by lens definitions, by \`GET /search\`, and by the \`search\` MCP tool.
One language, four surfaces: a query you write here can be pasted into the UI unchanged.

## Defaults

Literal substring, case-insensitive, NOT word-tokenised. \`inven\` matches \`Inventory\`.
This is deliberate and is the thing stemmed-tokeniser search always gets wrong.

## Operators

| Syntax | Meaning |
|---|---|
| \`a b\` | AND — both, in any order, anywhere |
| \`a \\| b\` | OR |
| \`-a\` | NOT |
| \`"drop shadow"\` | exact phrase, spaces included |
| \`/\\bFX_[A-Z]{2,}_\\d{3}\\b/\` | regex |
| \`*\` | one path segment |
| \`**\` | any number of path segments |

## Field filters

Field filters resolve against structured columns, never against text, so \`state:done\` is an
equality check and not a string match on the word "done".

| Filter | Meaning |
|---|---|
| \`path:Game.Inventory.**\` | everything in that subtree, at any depth |
| \`path:Game.*.UI\` | \`UI\` exactly one level under any direct child of \`Game\` |
| \`path:Game.Inventory\` | no wildcard: that node and everything beneath it |
| \`in:Game.Audio\` | scope to a subtree |
| \`state:in_review\` | a literal workflow state key |
| \`state:done\` | one of the five categories: matches any state in it |
| \`kind:bug\` | a registered node kind |
| \`assignee:dana\` | a principal handle |
| \`facet:discipline=art\` | a registered facet value |
| \`facet:platform\` | carries that facet key at all |
| \`is:open\` | not done and not dropped — i.e. live work |
| \`is:active\` / \`is:blocked\` / \`is:done\` / \`is:dropped\` | by state category |
| \`has:assignee\` \`has:objective\` \`has:children\` \`has:blockers\` | presence checks |
| \`from:nate\` \`after:2026-07-01\` | message author and time (message corpus) |

## States and categories

States are user-defined per workflow: \`blockout\`, \`in_review\`, \`awaiting_vo\`. Every state maps
to exactly one of five fixed **categories** — \`open\`, \`active\`, \`blocked\`, \`done\`,
\`dropped\` — and cross-discipline queries use categories, because the literal keys of an art
workflow and an engineering workflow have nothing in common. \`lattice://registry\` lists both.

## Examples

    facet:discipline=art is:open
    facet:milestone=vertical-slice -state:done
    in:Game.Inventory has:blockers
    path:Tech.Build.** kind:bug is:open
    inven ui
    "drop shadow"
`;

export function registerQueryReferenceResource(server: McpServer, deps: McpDeps): void {
  server.registerResource(
    'query-reference',
    'lattice://query-reference',
    {
      title: 'Query language reference',
      description:
        'The query language used by the search box, lenses, the REST /search endpoint, and the ' +
        'search tool. Includes which clauses the currently mounted search provider can evaluate.',
      mimeType: 'text/markdown',
    },
    (uri) => {
      const availability =
        deps.search === null
          ? [
              '',
              '## Availability on this server',
              '',
              'No search provider is mounted. The `search` tool says so rather than returning an',
              'empty list; use `tree` and `node_brief` to navigate.',
              '',
            ].join('\n')
          : [
              '',
              '## Availability on this server',
              '',
              `Mounted provider: \`${deps.search.id}\`, over ${[...deps.search.kinds].join(' and ')} results.`,
              '',
              'A clause the provider cannot evaluate is REFUSED with a message naming it — never',
              'dropped. An empty result therefore always means "nothing matched".',
              '',
              deps.search.id === 'nodes-core'
                ? [
                    'This is the interim node provider. It evaluates substring and phrase terms,',
                    'negation, `path:`, `in:`, `state:`, `kind:`, `assignee:`, `facet:`, `is:`,',
                    'and `has:assignee|objective|children|blockers`. It refuses `|` (or),',
                    '`/regex/`, `has:decision`, and `from:`/`after:`/`before:` — those arrive with',
                    'the real search package, which also brings the message corpus and ranking.',
                    'Results come back in path order; no relevance score is claimed.',
                  ].join('\n')
                : '',
            ].join('\n');

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'text/markdown',
            text: REFERENCE + availability,
          },
        ],
      };
    },
  );
}
