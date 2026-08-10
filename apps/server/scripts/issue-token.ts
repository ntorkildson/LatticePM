import { connect } from '@lattice/db';
import { ensurePrincipal } from '@lattice/core';
import { issueToken } from '../src/auth.js';
import { loadConfig } from '../src/config.js';

/**
 * Issue an API token.
 *
 *   pnpm --filter @lattice/server token -- --handle nate --name laptop
 *   pnpm --filter @lattice/server token -- --handle inv-pm --kind agent --name mcp
 *
 * The token is printed once. Nothing can recover it afterwards — only its hash is stored — so a
 * lost token is reissued rather than looked up.
 */
function arg(name: string, fallback?: string): string {
  const index = process.argv.indexOf(`--${name}`);
  const value = index === -1 ? undefined : process.argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    if (fallback !== undefined) return fallback;
    throw new Error(`missing --${name}`);
  }
  return value;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const { db, close } = connect({ connectionString: config.databaseUrl });

  try {
    const handle = arg('handle');
    const kind = arg('kind', 'human') as 'human' | 'agent' | 'service';
    const principal = await ensurePrincipal(db, {
      kind,
      handle,
      displayName: arg('display-name', handle),
    });

    const issued = await issueToken(db, { principalId: principal.id, name: arg('name', 'cli') });

    console.log(`principal : ${principal.handle} (${principal.kind}) ${principal.id}`);
    console.log(`token id  : ${issued.id}`);
    console.log(`token     : ${issued.token}`);
    console.log('');
    console.log('Store it now. Only its hash is kept, so this is the only time it is shown.');
  } finally {
    await close();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
