/**
 * A docs page with no dependencies.
 *
 * The usual answer is Swagger UI or Scalar from a CDN. Both are a script tag pointing at
 * somebody else's infrastructure, on a page that renders an internal API — which means the docs
 * break when the CDN does and leak a request per view. This renders the same document server
 * side, in one file, offline, and small enough to read.
 *
 * It is not an API console and does not try to be. `/openapi.json` is the machine-readable
 * artefact; anyone who wants a console can point one at it.
 */

interface OperationLike {
  operationId?: string;
  summary?: string;
  description?: string;
  tags?: string[];
  security?: unknown[];
  parameters?: { name: string; in: string; required?: boolean; description?: string }[];
  requestBody?: unknown;
  responses?: Record<string, { description?: string }>;
}

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** The subset of Markdown the descriptions actually use: `code` and **bold**. */
function inlineMarkdown(value: string): string {
  return escapeHtml(value)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
}

export function renderDocsPage(document: Record<string, unknown>): string {
  const info = (document['info'] ?? {}) as {
    title?: string;
    version?: string;
    description?: string;
  };
  const paths = (document['paths'] ?? {}) as Record<string, Record<string, OperationLike>>;
  const tags = (document['tags'] ?? []) as { name: string; description?: string }[];

  const byTag = new Map<string, string[]>();
  for (const [path, operations] of Object.entries(paths)) {
    for (const method of METHODS) {
      const operation = operations[method];
      if (operation === undefined) continue;
      const tag = operation.tags?.[0] ?? 'other';
      const entries = byTag.get(tag) ?? [];
      entries.push(renderOperation(method, path, operation));
      byTag.set(tag, entries);
    }
  }

  const known = tags.map((t) => t.name);
  const ordered = [
    ...known.filter((t) => byTag.has(t)),
    ...[...byTag.keys()].filter((t) => !known.includes(t)),
  ];

  const sections = ordered
    .map((tag) => {
      const description = tags.find((t) => t.name === tag)?.description ?? '';
      return `<section><h2 id="${escapeHtml(tag)}">${escapeHtml(tag)}</h2>${
        description === '' ? '' : `<p class="tag-description">${inlineMarkdown(description)}</p>`
      }${(byTag.get(tag) ?? []).join('')}</section>`;
    })
    .join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(info.title ?? 'API')} ${escapeHtml(info.version ?? '')}</title>
<style>
  :root { color-scheme: light dark; --fg: #16181d; --muted: #5b6472; --line: #e2e6ec; --bg: #fff; --code: #f3f5f8; }
  @media (prefers-color-scheme: dark) {
    :root { --fg: #e6e9ef; --muted: #97a1b0; --line: #2a2f38; --bg: #14161a; --code: #1d2027; }
  }
  * { box-sizing: border-box; }
  body { margin: 0 auto; max-width: 60rem; padding: 2rem 1.25rem 6rem; background: var(--bg); color: var(--fg);
         font: 15px/1.6 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
  h1 { font-size: 1.6rem; margin: 0 0 .25rem; }
  h2 { font-size: 1.05rem; text-transform: uppercase; letter-spacing: .08em; color: var(--muted);
       margin: 2.5rem 0 .5rem; }
  code { background: var(--code); padding: .1em .35em; border-radius: 4px; font-size: .9em;
         font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .lede { color: var(--muted); margin: 0 0 2rem; }
  .tag-description { color: var(--muted); margin: 0 0 1rem; }
  .op { border-top: 1px solid var(--line); padding: .9rem 0; }
  .sig { display: flex; align-items: baseline; gap: .6rem; flex-wrap: wrap; }
  .method { font: 600 12px/1 ui-monospace, monospace; letter-spacing: .06em; padding: .35em .5em;
            border-radius: 4px; background: var(--code); }
  .method.get { color: #1f6feb; } .method.post { color: #1a7f37; } .method.patch, .method.put { color: #9a6700; }
  .method.delete { color: #cf222e; }
  .path { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .95rem; }
  .summary { color: var(--muted); }
  .detail { margin: .5rem 0 0; }
  .params { margin: .5rem 0 0; padding: 0; list-style: none; color: var(--muted); font-size: .9rem; }
  .params li::before { content: "· "; }
  .lock { font-size: .8rem; color: var(--muted); }
</style>
</head>
<body>
<h1>${escapeHtml(info.title ?? 'API')} <span class="lock">v${escapeHtml(info.version ?? '')}</span></h1>
<p class="lede">${inlineMarkdown(info.description ?? '')}</p>
<p class="lede">Machine-readable: <a href="/openapi.json"><code>/openapi.json</code></a>. All endpoints except <code>/health</code>, <code>/ready</code>, <code>/openapi.json</code> and this page require <code>Authorization: Bearer &lt;token&gt;</code>.</p>
${sections}
</body>
</html>`;
}

function renderOperation(method: string, path: string, operation: OperationLike): string {
  const parameters = (operation.parameters ?? [])
    .map(
      (parameter) =>
        `<li><code>${escapeHtml(parameter.name)}</code> (${escapeHtml(parameter.in)}${
          parameter.required === true ? ', required' : ''
        })${parameter.description === undefined ? '' : ` — ${inlineMarkdown(parameter.description)}`}</li>`,
    )
    .join('');

  const statuses = Object.keys(operation.responses ?? {})
    .sort()
    .map((status) => `<code>${escapeHtml(status)}</code>`)
    .join(' ');

  return `<div class="op">
  <div class="sig">
    <span class="method ${method}">${method.toUpperCase()}</span>
    <span class="path">${escapeHtml(path)}</span>
    <span class="summary">${escapeHtml(operation.summary ?? '')}</span>
  </div>
  ${operation.description === undefined ? '' : `<p class="detail">${inlineMarkdown(operation.description)}</p>`}
  ${parameters === '' ? '' : `<ul class="params">${parameters}</ul>`}
  <p class="params">responses: ${statuses}${operation.requestBody === undefined ? '' : ' · JSON body required'}</p>
</div>`;
}
