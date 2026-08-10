import { encodePrincipal, principalListWireSchema, principalWireSchema } from '@lattice/schema';
import type { Router } from '../http/route.js';

/**
 * Who exists, and who you are.
 *
 * Two reads, both of which a client cannot fake. `node.assignee_id` is a UUID and a human picks
 * an assignee by name, so an assignee control needs the directory; and a client that stores a
 * bearer token needs a way to ask the server whether it is still good and whose it is, which is
 * otherwise only answerable by making an unrelated request and reading the status code.
 *
 * There is no write here. Invitation, magic links, and token issuance belong to the auth
 * workstream; `scripts/issue-token.ts` is the M1 answer.
 */
export function registerPrincipalRoutes(router: Router): void {
  router.add(
    {
      method: 'GET',
      url: '/principals/me',
      operationId: 'whoAmI',
      summary: 'The authenticated principal',
      description:
        'The principal this credential resolves to. In `dev` auth mode that is the configured dev principal, which is how a client can tell it is talking to a server with authentication switched off.',
      tags: ['principals'],
      responses: [
        { status: 200, schema: principalWireSchema, description: 'The calling principal.' },
      ],
      errors: [401],
    },
    async ({ principal }) => ({ body: encodePrincipal(principal) }),
  );

  router.add(
    {
      method: 'GET',
      url: '/principals',
      operationId: 'listPrincipals',
      summary: 'List principals',
      description:
        'Humans, agents, and services, ordered by handle. Disabled principals are included — a node assigned to someone who has left still has to show who that was — so a client offering an assignee picker filters on `disabledAt` itself.',
      tags: ['principals'],
      responses: [
        { status: 200, schema: principalListWireSchema, description: 'Every principal.' },
      ],
      errors: [401, 403],
    },
    async ({ principal, deps }) => {
      const principals = await deps.service.listPrincipals(principal);
      return { body: { principals: principals.map(encodePrincipal) } };
    },
  );
}
