import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect } from '@lattice/db';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { resolveCaller, UnauthenticatedError } from './auth.js';
import { loadConfig } from './config.js';
import { describeScope } from './format.js';
import { createMcpServer } from './server.js';

/**
 * The process.
 *
 * Two transports. **stdio** is the one that matters: it is how Claude Desktop, Claude Code, and
 * every other local MCP client starts a server, and it needs no port, no token in a URL, and no
 * network exposure. **HTTP** (Streamable HTTP, stateless) is here because it was twenty lines
 * once stdio worked, and because a remote agent needs something to connect to.
 *
 * ON STDOUT: in stdio mode the protocol owns it. A stray `console.log` anywhere in the process
 * corrupts the JSON-RPC stream and the failure looks like a client bug, so every diagnostic in
 * this package writes to stderr and the lint rule that bans `console.log` is doing real work
 * here rather than enforcing taste.
 */

async function main(): Promise<void> {
  const config = loadConfig();
  const { db, close } = connect({
    connectionString: config.databaseUrl,
    statementTimeoutMs: config.statementTimeoutMs,
  });

  let caller;
  try {
    caller = await resolveCaller(db, config);
  } catch (error) {
    await close();
    if (error instanceof UnauthenticatedError) {
      process.stderr.write(`[lattice-mcp] ${error.message}\n`);
      process.exit(1);
    }
    throw error;
  }

  const { principal, scope } = caller;
  // The scope is announced at startup because a token that reaches less than its operator
  // expected is otherwise a silent failure: every write comes back forbidden and nothing on
  // stderr says why.
  process.stderr.write(
    `[lattice-mcp] acting as ${principal.kind} '${principal.handle}' ` +
      `(${principal.displayName}), ${describeScope(scope)}\n`,
  );

  if (config.transport === 'stdio') {
    const { server } = createMcpServer({ db, caller, config });
    const transport = new StdioServerTransport();
    await server.connect(transport);
    process.stderr.write('[lattice-mcp] listening on stdio\n');

    const shutdown = async (): Promise<void> => {
      await server.close();
      await close();
      process.exit(0);
    };
    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
    return;
  }

  // Stateless Streamable HTTP: a fresh server and transport per request, so there is no session
  // table to keep, nothing to expire, and no state for two concurrent clients to share. The
  // server object is cheap — it is tool registration over an already-built service.
  const http = createServer((req, res) => {
    void handleHttpRequest(req, res, () => createMcpServer({ db, caller, config }).server);
  });

  http.listen(config.port, config.host, () => {
    process.stderr.write(
      `[lattice-mcp] listening on http://${config.host}:${config.port}/mcp (streamable http, stateless)\n`,
    );
  });

  const shutdown = async (): Promise<void> => {
    http.close();
    await close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

async function handleHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  build: () => ReturnType<typeof createMcpServer>['server'],
): Promise<void> {
  if (!req.url?.startsWith('/mcp')) {
    res.writeHead(404).end('not found');
    return;
  }

  const server = build();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, await readJsonBody(req));
  } catch (error) {
    process.stderr.write(`[lattice-mcp] http request failed: ${String(error)}\n`);
    if (!res.headersSent) res.writeHead(500).end('internal error');
  }
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  if (req.method !== 'POST') return undefined;
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw === '' ? undefined : JSON.parse(raw);
}

export { createMcpServer, type CreateMcpServerOptions, type LatticeMcpServer } from './server.js';
export { loadConfig, type McpConfig } from './config.js';
export { resolveCaller, hashToken, UnauthenticatedError } from './auth.js';
export type { QueryParser, SearchEngine } from './search/seam.js';
export { createSearchEngine, ServiceNodeProvider } from './search/engine.js';
export type { McpDeps, PrincipalIdentity } from './deps.js';

/** `pnpm --filter @lattice/mcp start`. Guarded so importing this module never opens a pool. */
if (process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error: unknown) => {
    process.stderr.write(`[lattice-mcp] fatal: ${String(error)}\n`);
    process.exit(1);
  });
}
