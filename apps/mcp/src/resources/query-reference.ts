import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { FILTERS, HAS_TARGETS, IS_VALUES, type Capability } from '@lattice/search';
import type { McpDeps } from '../deps.js';

/**
 * `lattice://query-reference` — the query language, §6.4.
 *
 * One language for the search box, lens definitions, `GET /search`, and the `search` tool. An
 * agent that reads this writes `facet:discipline=art in:Game.Inventory` instead of guessing, and
 * a human can paste the same string into the UI and see the same list.
 *
 * The filter table is GENERATED from `FILTERS` in `@lattice/search`, not written out here. That
 * is the whole reason the parser keeps its vocabulary in a table instead of a switch: a hand-
 * written copy of the language is a second specification of it, and this resource is exactly
 * where a wrong one does the most damage — an agent reads it, believes it, and writes queries
 * against a language nobody implements. This file used to document `is:open` as "not done and
 * not dropped" while `@lattice/search` read it as the `open` category, which is that failure in
 * miniature.
 *
 * The availability section is generated too, from the mounted providers' `capabilities()`,
 * because "which parts work today" is a property of the deployment and a stale answer to it is
 * worse than none.
 */

const CAPABILITY_SYNTAX: Partial<Record<Capability, string>> = {
  substr: 'bare terms (substring)',
  phrase: '"quoted phrases"',
  regex: '/regular expressions/',
  glob: 'path globs (`*`, `**`)',
  'field:path': '`path:` and `in:`',
  'field:title': '`title:`',
  'field:body': '`body:`',
  'field:objective': '`objective:`',
  'field:facet': '`facet:`',
  'field:state': '`state:`',
  'field:stateCategory': '`is:` state categories',
  'field:kind': '`kind:`',
  'field:author': '`from:`',
  'field:assignee': '`assignee:`',
  'field:pm': '`pm:`',
  'field:class': '`is:system` / `is:user`',
  'field:date': '`before:` / `after:`',
  'has:assignee': '`has:assignee`',
  'has:pm': '`has:pm`',
  'has:objective': '`has:objective`',
  'has:body': '`has:body`',
  'has:children': '`has:children`',
  'has:decision': '`has:decision`',
  'has:thread': '`has:thread`',
  'has:progress': '`has:progress`',
  'has:facet': '`has:facet`',
  'has:archived': '`has:archived`',
  'has:blocker': '`has:blocker`',
};

const ALL_CAPABILITIES = Object.keys(CAPABILITY_SYNTAX) as Capability[];

function filterTable(): string {
  const rows = FILTERS.map(
    (filter) => `| \`${filter.example}\` | ${filter.summary.replace(/\|/g, '\\|')} |`,
  );
  return ['| Example | Meaning |', '|---|---|', ...rows].join('\n');
}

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
| \`/\\bFX_[A-Z]{2,}_\\d{3}\\b/\` | regex (JavaScript, not POSIX) |
| \`*\` | one path segment |
| \`**\` | any number of path segments |

## Field filters

Field filters resolve against structured columns, never against text, so \`state:done\` is an
equality check on a state key and not a string match on the word "done".

${filterTable()}

## States, categories, and \`is:\`

States are user-defined per workflow: \`blockout\`, \`in_review\`, \`awaiting_vo\`. Every state maps
to exactly one of five fixed **categories** — \`open\`, \`active\`, \`blocked\`, \`done\`,
\`dropped\` — and cross-discipline queries use categories, because the literal state keys of an
art workflow and an engineering workflow have nothing in common. \`lattice://registry\` lists
both.

\`is:\` takes ${IS_VALUES.map((value) => `\`${value}\``).join(', ')}.

**Read \`is:open\` as the \`open\` category and nothing else.** It means "filed, not started" —
work that is not yet \`active\` and not yet \`blocked\`. It is NOT a synonym for "unfinished".

**"Still live work" is \`is:live\`**, which is \`open\`, \`active\`, or \`blocked\` — everything
that is neither \`done\` nor \`dropped\`. \`is:closed\` is the complement. These two are the
unions worth naming, and they are defined once in \`@lattice/schema\` so nothing anywhere carries
a second definition of "still open".

\`state:\` is always a literal workflow state and is never checked against a list, because states
are rows a studio writes. \`state:done\` matches a workflow whose state is literally named
\`done\`; the category is \`is:done\`.

## Examples

    facet:discipline=art is:live
    facet:milestone=vertical-slice -is:done
    in:Game.Inventory is:blocked
    path:Tech.Build.** kind:bug is:open
    assignee:dana is:active
    pm:nate is:blocked
    has:pm -has:assignee
    inven ui
    "drop shadow"

\`has:\` takes ${HAS_TARGETS.map((target) => `\`${target}\``).join(', ')}.
`;

function availabilitySection(deps: McpDeps): string {
  if (deps.search === null) {
    return [
      '',
      '## Availability on this server',
      '',
      'No search engine is mounted. The `search` tool says so rather than returning an empty',
      'list; use `tree` and `node_brief` to navigate.',
      '',
    ].join('\n');
  }

  const providers = deps.search.providers ?? [];
  const lines = [
    '',
    '## Availability on this server',
    '',
    'A clause the mounted engine cannot evaluate is REFUSED with a message naming it — never',
    'dropped, and never post-filtered silently. An empty result therefore always means',
    '"nothing matched".',
    '',
  ];

  if (providers.length === 0) {
    lines.push('The mounted engine does not enumerate its providers.', '');
    return lines.join('\n');
  }

  const evaluable = new Set<string>();
  for (const provider of providers)
    for (const capability of provider.capabilities()) {
      evaluable.add(capability);
    }

  const missing = ALL_CAPABILITIES.filter((capability) => !evaluable.has(capability)).map(
    (capability) => CAPABILITY_SYNTAX[capability] ?? capability,
  );

  for (const provider of providers) {
    lines.push(
      `- \`${provider.id}\` — ${[...provider.kinds].join(' and ')} results` +
        (provider.writable ? '' : ', read-only'),
    );
  }
  lines.push('');
  lines.push(
    missing.length === 0
      ? 'Every clause in this document is evaluated natively.'
      : `Not evaluable here: ${missing.join(', ')}. Everything else in this document is.`,
  );
  lines.push('');
  return lines.join('\n');
}

export function registerQueryReferenceResource(server: McpServer, deps: McpDeps): void {
  server.registerResource(
    'query-reference',
    'lattice://query-reference',
    {
      title: 'Query language reference',
      description:
        'The query language used by the search box, lenses, the REST /search endpoint, and the ' +
        'search tool. Includes which clauses the currently mounted search engine can evaluate.',
      mimeType: 'text/markdown',
    },
    (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'text/markdown',
          text: REFERENCE + availabilitySection(deps),
        },
      ],
    }),
  );
}
