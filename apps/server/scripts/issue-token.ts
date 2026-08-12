import { connect } from '@lattice/db';
import { ensurePrincipal, issueToken } from '@lattice/core';
import {
  GRANTABLE_ACTIONS,
  type GrantableAction,
  type IssueTokenScopeInput,
} from '@lattice/schema';
import { nodeRefFromParam } from '../src/http/refs.js';
import { loadConfig } from '../src/config.js';

/**
 * Issue an API token.
 *
 *   pnpm --filter @lattice/server token -- --handle nate --name laptop
 *   pnpm --filter @lattice/server token -- --handle inv-pm --kind agent --name mcp
 *
 * A token may also be *scoped* — narrowed to one or more subtrees, and optionally to a subset of
 * verbs — which is the credential you hand an agent:
 *
 *   pnpm --filter @lattice/server token -- --handle inv-pm --kind agent --name mcp \
 *     --scope-path Game.Inventory
 *   pnpm --filter @lattice/server token -- --handle inv-pm --kind agent --name mcp \
 *     --scope-path Game.Inventory --scope-path Game.Audio --scope-action write --scope-action post
 *
 * Both flags repeat. `--scope-path` takes a path or a node uuid, interchangeably, and every one
 * has to name a live node — a scope pointing at nothing is rejected at mint time rather than
 * becoming a credential that silently reaches nowhere. `--scope-action` is drawn from
 * GRANTABLE_ACTIONS, and omitting it means "every verb the principal already has".
 *
 * A scope only ever attenuates. It cannot grant its holder anything their principal could not
 * already do, so scoping is not how an agent is given access — a `role` and a `path_grant` are.
 * See the header of `packages/schema/src/token.ts`.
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

/** Every value of a repeatable flag, in the order given. Empty when the flag is absent. */
function args(name: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < process.argv.length; index += 1) {
    if (process.argv[index] !== `--${name}`) continue;
    const value = process.argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`missing value for --${name}`);
    }
    values.push(value);
  }
  return values;
}

/**
 * Build the scope from `--scope-path` / `--scope-action`, or `undefined` for an unscoped token.
 *
 * Each `--scope-path` goes through `nodeRefFromParam`, the same one-segment-two-schemes reader
 * the HTTP routes use, so `--scope-path Game.Inventory` and `--scope-path 9f3c…` mean here what
 * they mean in a URL. Whether the node EXISTS is not checked here — resolving each ref against
 * the live tree is `issueToken`'s job, and it is the only thing holding the database.
 *
 * Verbs are checked here rather than left to the schema so that a typo comes back as the list of
 * verbs that exist instead of a Zod union error.
 */
function scopeArg(): IssueTokenScopeInput | undefined {
  const paths = args('scope-path');
  const actions = args('scope-action');

  if (paths.length === 0) {
    if (actions.length > 0) {
      throw new Error('--scope-action needs a --scope-path; a verb on its own scopes nothing');
    }
    return undefined;
  }

  for (const action of actions) {
    if (!(GRANTABLE_ACTIONS as readonly string[]).includes(action)) {
      throw new Error(
        `unknown --scope-action ${action}; expected one of ${GRANTABLE_ACTIONS.join(', ')}`,
      );
    }
  }

  const refs = paths.map((value) => nodeRefFromParam(value));
  return actions.length === 0
    ? { paths: refs }
    : { paths: refs, actions: actions as GrantableAction[] };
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

    const scope = scopeArg();
    const issued = await issueToken(db, {
      principalId: principal.id,
      name: arg('name', 'cli'),
      ...(scope === undefined ? {} : { scope }),
    });

    console.log(`principal : ${principal.handle} (${principal.kind}) ${principal.id}`);
    console.log(`token id  : ${issued.id}`);
    console.log(`token     : ${issued.token}`);

    // The resolved scope, not the requested one: paths came in as refs and come back as the
    // (nodeId, path) pairs actually stored, which is what you want to read back before handing
    // the credential to an agent.
    if (issued.scope === null) {
      console.log('scope     : none — as capable as its principal');
    } else {
      for (const [index, entry] of issued.scope.paths.entries()) {
        console.log(
          `${index === 0 ? 'scope     :' : '          :'} ${entry.path} (${entry.nodeId})`,
        );
      }
      const actions = issued.scope.actions;
      console.log(
        `actions   : ${actions === undefined ? 'every verb the principal has' : actions.join(', ')}`,
      );
    }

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
