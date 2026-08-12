import { isAtOrBelow, loadLiveGrants, type Action } from '@lattice/core';
import type { Node } from '@lattice/schema';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpDeps } from '../deps.js';
import { toToolError } from '../errors.js';
import { encodeScope, jsonResult } from '../format.js';

/**
 * `whoami` — what this credential is, and how far it reaches.
 *
 * An agent that cannot discover its own authority discovers it by failing: it tries to archive a
 * node outside its scope, reads "forbidden", tries the parent, reads "forbidden", and has spent
 * three turns learning something one read could have told it. Worse, the failures look identical
 * to a node that does not exist, so the agent's next guess is usually about the path rather than
 * about the permission.
 *
 * So this answers the planning question rather than the identity question. Handle, kind, and role
 * are the cheap part; the useful part is `authority`, which names — per verb — whether this
 * credential reaches the whole tree, a list of subtrees, or nothing.
 *
 * THE ANSWERS COME FROM THE REAL AUTHORIZER, never from a second reading of the policy. This file
 * asks `service.context(caller)` for the very `Authorizer` every service method will consult —
 * role policy, live path grants, and token scope already composed — and then calls it. A
 * hand-written summary of "an agent with a scoped token may write under its scope" would be a
 * second implementation of `packages/core/src/authorize.ts`, in the one place where being wrong
 * is invisible: the agent would believe it and plan against it.
 *
 * WHY PROBING A CANDIDATE SET IS COMPLETE, and not an approximation. `authorize` has exactly two
 * shapes of allow for a non-read verb: over the whole tree (`node === null`), or over a node
 * covered by a grant or a scope. Both a `path_grant` and a `TokenScope` entry name a subtree, so
 * the union of those subtrees contains every node any narrower allow could apply to. Probe the
 * whole tree, then probe each candidate, and there is nowhere left for a permission to hide.
 */
export function registerWhoamiTool(server: McpServer, deps: McpDeps): void {
  server.registerTool(
    'whoami',
    {
      title: 'Who this token is',
      description:
        'The principal this session acts as and exactly what it may do: handle, kind (agent, ' +
        "human, or service), role, the presented token's path scope, this principal's path " +
        'grants, and — per verb — whether writing, posting, assigning, and administering reach ' +
        'the whole tree, a list of subtrees, or nothing. Also states how destructive operations ' +
        'behave for this principal. Call it once at the start of a session: planning against a ' +
        'guess about your own authority costs more turns than reading it.',
      inputSchema: {},
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async () => {
      try {
        const { service, caller, db } = deps;
        const { principal } = caller;

        // The real authorizer, with grants loaded and the token scope already wrapped around it.
        const ctx = await service.context(caller);

        // This principal's own grants, read directly because `service.listPathGrants` is an
        // `admin` operation — an admin screen listing everybody's grants is a different question
        // from "what am I holding", and nobody needs permission to be told who they are.
        const grants = await loadLiveGrants(db, principal.id);

        const candidates = await resolveCandidates(deps, [
          ...(caller.scope?.paths.map((entry) => entry.nodeId) ?? []),
          ...grants.map((grant) => grant.nodeId),
        ]);

        const reach = (action: Action): unknown => {
          if (ctx.authorizer(principal, action, null).allowed) return 'the whole tree';
          const paths = candidates
            .filter((node) => ctx.authorizer(principal, action, node).allowed)
            .map((node) => node.path);
          const outermost = paths.filter(
            (path) => !paths.some((other) => other !== path && isAtOrBelow(path, other)),
          );
          return outermost.length === 0 ? 'nothing' : outermost;
        };

        return jsonResult({
          handle: principal.handle,
          name: principal.displayName,
          id: principal.id,
          kind: principal.kind,
          role: principal.role,
          tokenScope: encodeScope(caller.scope),
          ...(grants.length === 0
            ? {}
            : {
                pathGrants: grants.map((grant) => ({
                  path: grant.path,
                  actions: grant.actions,
                })),
                ...(principal.role === 'contractor'
                  ? {}
                  : {
                      pathGrantsNote: `Path grants are only consulted for the contractor role; you are a ${principal.role}, so these add nothing to what you already hold.`,
                    }),
              }),
          authority: {
            // Not probed: `read` is unconditional for every role, ungrantable by construction,
            // and explicitly not attenuated by a token scope. See `packages/core/authorize.ts`.
            read: 'the whole tree — reads are never restricted in Lattice, by role, grant, or scope',
            write: reach('write'),
            post: reach('post'),
            assign: reach('assign'),
            admin: ctx.authorizer(principal, 'admin', null).allowed,
          },
          destructiveOperations:
            principal.kind === 'agent'
              ? 'Gated. Archiving, unarchiving, moving, deleting an edge, and any transition into ' +
                'a done or dropped state are refused with `proposal_required` and recorded as a ' +
                "proposal announced in the target node's channel. Nothing changes until a human " +
                'approves it. You may withdraw your own pending proposal; you may not approve ' +
                'any proposal, including your own.'
              : `Direct. You are a ${principal.kind} principal, so destructive operations execute immediately, and you are who approves an agent's proposals.`,
        });
      } catch (error) {
        return toToolError(error);
      }
    },
  );
}

/**
 * The subtrees a narrower allow could apply to, as live nodes.
 *
 * By id rather than by the stored path, because both a scope entry and a grant row carry an id
 * that is the identity and a path that is a record — `verifyToken` re-derives one and `moveNode`
 * repairs the other, and reading the id is what makes this agree with the authorizer after a
 * subtree moves. A node that no longer exists is dropped: that is what a scope entry pointing at
 * a deleted subtree already means to `authorize`, which is "nothing".
 */
async function resolveCandidates(deps: McpDeps, ids: readonly string[]): Promise<Node[]> {
  const unique = [...new Set(ids)];
  const nodes: Node[] = [];
  for (const id of unique) {
    try {
      nodes.push((await deps.service.getNode(deps.caller, { id })).node);
    } catch {
      continue;
    }
  }
  return nodes;
}
