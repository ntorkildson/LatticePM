import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Node, Principal, PrincipalRole } from '@lattice/schema';
import { LatticeService } from '../src/service.js';
import {
  allowAllAuthenticated,
  rolePolicy,
  type Action,
  type Authorizer,
  type LiveGrant,
} from '../src/authorize.js';
import { ForbiddenError } from '../src/errors.js';
import { createHarness, type Harness } from './helpers/harness.js';

const ALL_ACTIONS: Action[] = ['read', 'write', 'post', 'assign', 'admin'];

/** A minimal message body, for the chat half of the sweep. */
const BODY = [{ type: 'text', spans: [{ text: 'nope' }] }];

/** A node is only ever read for its `path` and its `id` by the policy. */
function fakeNode(path: string): Node {
  return {
    id: '00000000-0000-0000-0000-0000000000aa',
    parentId: null,
    path,
    slug: path.split('.').at(-1)!,
    title: path,
    kind: 'area',
    workflowId: '00000000-0000-0000-0000-0000000000bb',
    state: 'idea',
    stateCategory: 'open',
    progress: 0,
    objective: null,
    body: null,
    ext: {},
    assigneeId: null,
    pmId: null,
    sortKey: 'a0',
    facetsResolved: {},
    createdBy: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    archivedAt: null,
  };
}

function principalWith(role: PrincipalRole, overrides: Partial<Principal> = {}): Principal {
  return {
    id: '00000000-0000-0000-0000-0000000000cc',
    kind: 'human',
    handle: role === 'contractor' ? 'dana' : role,
    displayName: role,
    role,
    createdAt: new Date(0),
    disabledAt: null,
    ...overrides,
  };
}

function grant(path: string, actions: LiveGrant['actions']): LiveGrant {
  return { id: '00000000-0000-0000-0000-0000000000dd', nodeId: fakeNode(path).id, path, actions };
}

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
});
afterAll(async () => {
  await h.close();
});

describe('the permission seam', () => {
  it('allows read and write to any authenticated principal, human or agent', () => {
    for (const action of ['read', 'write', 'post', 'assign', 'admin'] as Action[]) {
      expect(allowAllAuthenticated(h.nate, action, null).allowed).toBe(true);
      expect(allowAllAuthenticated(h.agent, action, null).allowed).toBe(true);
    }
  });

  it('denies a disabled principal', () => {
    const disabled: Principal = { ...h.nate, disabledAt: new Date() };
    const decision = allowAllAuthenticated(disabled, 'read', null);
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain('disabled');
  });

  it('always states a reason, for allows as well as denials', () => {
    expect(allowAllAuthenticated(h.nate, 'write', null).reason.length).toBeGreaterThan(0);
  });

  it('is consulted by every read and every write, so a stricter policy takes effect everywhere', async () => {
    // The point of the seam is that there is exactly one place to change. This asserts that
    // swapping the implementation reaches every operation, which is the property that will be
    // load-bearing the day a real model is written.
    const seen: Array<{ action: Action; nodeId: string | null }> = [];
    const denyAll: Authorizer = (_principal, action, node) => {
      seen.push({ action, nodeId: node?.id ?? null });
      return { allowed: false, reason: 'test policy denies everything' };
    };

    const strict = new LatticeService({ db: h.db, authorizer: denyAll });
    const permissive = new LatticeService({ db: h.db, authorizer: allowAllAuthenticated });
    const node = await permissive.createNode(h.nate, { title: 'Game', kind: 'area' });
    const other = await permissive.createNode(h.nate, { title: 'Tech', kind: 'area' });
    // A real edge, because `deleteEdge` has to load one before it knows which node to authorize
    // against — an unknown id would 404 before reaching the seam and the sweep would pass
    // without proving anything.
    const edge = await permissive.createEdge(h.nate, {
      kind: 'relates-to',
      src: { id: node.node.id },
      dst: { id: other.node.id },
    });
    // Likewise a real message: every `/messages/:id` method resolves the row before it knows
    // which channel node to authorize against.
    const message = await permissive.postMessage(h.nate, {
      channel: { id: node.node.id },
      body: BODY,
    });

    const attempts: Array<[string, () => Promise<unknown>]> = [
      ['getNode', () => strict.getNode(h.nate, { id: node.node.id })],
      ['listChildren', () => strict.listChildren(h.nate, { id: node.node.id })],
      ['listRoots', () => strict.listRoots(h.nate)],
      ['getSubtree', () => strict.getSubtree(h.nate, { id: node.node.id })],
      ['createNode', () => strict.createNode(h.nate, { title: 'Nope', kind: 'area' })],
      ['moveNode', () => strict.moveNode(h.nate, { node: { id: node.node.id }, newSlug: 'Nope' })],
      [
        'renameNode',
        () => strict.renameNode(h.nate, { node: { id: node.node.id }, title: 'Nope' }),
      ],
      ['archiveNode', () => strict.archiveNode(h.nate, { node: { id: node.node.id } })],
      ['setState', () => strict.setState(h.nate, { node: { id: node.node.id }, state: 'active' })],
      [
        'setFacet',
        () => strict.setFacet(h.nate, { node: { id: node.node.id }, key: 'k', value: 'v' }),
      ],
      [
        'removeFacet',
        () => strict.removeFacet(h.nate, { node: { id: node.node.id }, key: 'k', value: 'v' }),
      ],
      ['listFacets', () => strict.listFacets(h.nate, { id: node.node.id })],
      [
        'createEdge',
        () =>
          strict.createEdge(h.nate, {
            kind: 'relates-to',
            src: { id: node.node.id },
            dst: { id: node.node.id },
          }),
      ],
      ['listEdges', () => strict.listEdges(h.nate, { id: node.node.id })],
      ['listEvents', () => strict.listEvents(h.nate)],
      ['getWorkflowByKey', () => strict.getWorkflowByKey(h.nate, 'basic')],
      // M1 methods the original sweep did not name. Added because the sweep's whole value is
      // being exhaustive: a method missing from it is a method that could quietly stop asking.
      ['getNodeBrief', () => strict.getNodeBrief(h.nate, { id: node.node.id })],
      ['readNodeCorpus', () => strict.readNodeCorpus(h.nate)],
      ['patchNode', () => strict.patchNode(h.nate, { id: node.node.id }, { title: 'Nope' })],
      ['unarchiveNode', () => strict.unarchiveNode(h.nate, { node: { id: node.node.id } })],
      ['deleteEdge', () => strict.deleteEdge(h.nate, edge.edge.id)],
      ['listWorkflows', () => strict.listWorkflows(h.nate)],
      [
        'createWorkflow',
        () =>
          strict.createWorkflow(h.nate, {
            key: 'nope',
            label: 'Nope',
            states: [{ key: 'idea', label: 'Idea', category: 'open' }],
          }),
      ],
      ['updateWorkflow', () => strict.updateWorkflow(h.nate, node.node.id, { label: 'Nope' })],
      ['listNodeKinds', () => strict.listNodeKinds(h.nate)],
      ['createNodeKind', () => strict.createNodeKind(h.nate, { key: 'nope', label: 'Nope' })],
      ['listPrincipals', () => strict.listPrincipals(h.nate)],
      ['listFacetVocabulary', () => strict.listFacetVocabulary(h.nate)],
      ['createFacetKey', () => strict.createFacetKey(h.nate, { key: 'nope' })],
      ['addFacetValues', () => strict.addFacetValues(h.nate, 'nope', { values: ['x'] })],
      ['maxEventSeq', () => strict.maxEventSeq(h.nate)],
      ['getEventsBySeq', () => strict.getEventsBySeq(h.nate, [1n])],

      // M2 auth methods. `register` and `login` are deliberately absent: they produce a
      // principal and therefore cannot consult a policy about one. Everything downstream of
      // them is here.
      ['logout', () => strict.logout(h.nate, {}, null)],
      ['listSessions', () => strict.listSessions(h.nate)],
      ['revokeSession', () => strict.revokeSession(h.nate, node.node.id)],
      [
        'changePassword',
        () =>
          strict.changePassword(
            h.nate,
            { currentPassword: 'whatever', newPassword: 'a-long-enough-password' },
            null,
          ),
      ],
      ['createInvite', () => strict.createInvite(h.nate, { role: 'member' })],
      ['listInvites', () => strict.listInvites(h.nate)],
      ['revokeInvite', () => strict.revokeInvite(h.nate, { id: node.node.id })],
      [
        'setPrincipalRole',
        () => strict.setPrincipalRole(h.nate, { principalId: h.agent.id, role: 'admin' }),
      ],
      [
        'setPrincipalDisabled',
        () => strict.setPrincipalDisabled(h.nate, { principalId: h.agent.id, disabled: true }),
      ],
      [
        'createPathGrant',
        () =>
          strict.createPathGrant(h.nate, {
            principalId: h.agent.id,
            node: { id: node.node.id },
            actions: ['write'],
          }),
      ],
      ['listPathGrants', () => strict.listPathGrants(h.nate)],
      ['revokePathGrant', () => strict.revokePathGrant(h.nate, { id: node.node.id })],

      // M2 chat. The message-id methods are given a REAL message for the same reason `deleteEdge`
      // is given a real edge: they load the row to find out which node to authorize against, so a
      // bogus id would 404 before reaching the seam and the sweep would pass without proving
      // anything.
      [
        'postMessage',
        () => strict.postMessage(h.nate, { channel: { id: node.node.id }, body: BODY }),
      ],
      ['editMessage', () => strict.editMessage(h.nate, { id: message.message.id, body: BODY })],
      ['deleteMessage', () => strict.deleteMessage(h.nate, { id: message.message.id })],
      ['decideMessage', () => strict.decideMessage(h.nate, { id: message.message.id })],
      ['undecideMessage', () => strict.undecideMessage(h.nate, { id: message.message.id })],
      ['getMessage', () => strict.getMessage(h.nate, message.message.id)],
      ['listChannelMessages', () => strict.listChannelMessages(h.nate, { id: node.node.id })],
      ['listDecisions', () => strict.listDecisions(h.nate, { id: node.node.id })],
      ['listInboundReferences', () => strict.listInboundReferences(h.nate, { id: node.node.id })],
      ['listOutboundReferences', () => strict.listOutboundReferences(h.nate, message.message.id)],
      ['getChannelSettings', () => strict.getChannelSettings(h.nate, { id: node.node.id })],
      [
        'setChannelDigest',
        () =>
          strict.setChannelDigest(h.nate, {
            node: { id: node.node.id },
            digestDescendants: true,
          }),
      ],
      ['getChannelDigest', () => strict.getChannelDigest(h.nate, { id: node.node.id })],
      ['markChannelRead', () => strict.markChannelRead(h.nate, { channel: { id: node.node.id } })],
      ['listUnread', () => strict.listUnread(h.nate)],
    ];

    for (const [name, attempt] of attempts) {
      await expect(attempt(), `${name} should consult the authorizer`).rejects.toBeInstanceOf(
        ForbiddenError,
      );
    }
    expect(seen.length).toBe(attempts.length);

    // A denied write leaves nothing behind.
    const nodes = await h.db.execute<{ count: string }>(sql`SELECT count(*) AS count FROM node`);
    expect(Number(nodes.rows[0]!.count)).toBe(2);
  });

  it('carries the node into the decision, so a future path-scoped policy has what it needs', async () => {
    const subjects: Array<string | null> = [];
    const recording: Authorizer = (_p, _a, node) => {
      subjects.push(node?.path ?? null);
      return { allowed: true, reason: 'recording' };
    };
    const service = new LatticeService({ db: h.db, authorizer: recording });

    const root = await service.createNode(h.nate, { title: 'Game', kind: 'area' });
    await service.createNode(h.nate, {
      parent: { id: root.node.id },
      title: 'Inventory',
      kind: 'feature',
    });

    // Creating a root is checked against `null` (the whole tree); creating a child is checked
    // against the parent, which is the node a prefix scope would be compared to.
    expect(subjects).toEqual([null, 'Game']);
  });
});

/**
 * The M2 policy, exhaustively.
 *
 * `rolePolicy` is a pure function of a principal, a verb, a node, and a list of grants, so this
 * whole describe block runs without a database. That is the point of having built it that way:
 * the matrix below is the security model, and it should be readable and checkable in one screen
 * rather than inferred from twelve integration tests.
 */
describe('the role policy', () => {
  const node = fakeNode('Game.Audio.Foley');
  const elsewhere = fakeNode('Tech.Pipeline');

  it('denies a disabled principal every action, whatever their role', () => {
    for (const role of ['admin', 'member', 'contractor'] as PrincipalRole[]) {
      const disabled = principalWith(role, { disabledAt: new Date() });
      for (const action of ALL_ACTIONS) {
        const decision = rolePolicy([])(disabled, action, node);
        expect(decision.allowed, `${role} ${action}`).toBe(false);
        expect(decision.reason).toContain('disabled');
      }
    }
  });

  it('allows an admin everything, node-scoped or not', () => {
    const admin = principalWith('admin');
    for (const action of ALL_ACTIONS) {
      expect(rolePolicy([])(admin, action, node).allowed, action).toBe(true);
      expect(rolePolicy([])(admin, action, null).allowed, `${action} (null)`).toBe(true);
    }
  });

  it('allows a member everything but admin', () => {
    const member = principalWith('member');
    for (const action of ['read', 'write', 'post', 'assign'] as Action[]) {
      expect(rolePolicy([])(member, action, node).allowed, action).toBe(true);
      expect(rolePolicy([])(member, action, null).allowed, `${action} (null)`).toBe(true);
    }
    const denied = rolePolicy([])(member, 'admin', null);
    expect(denied.allowed).toBe(false);
    expect(denied.reason).toContain('require the admin role');
  });

  it('gives a member no extra power from a grant, and takes none away', () => {
    // Grants are additive and a member already has everything one could add except `admin`,
    // which is not grantable in practice. A grant on a member is therefore inert, by design.
    const member = principalWith('member');
    const withGrant = rolePolicy([grant('Game', ['write', 'admin'])]);
    expect(withGrant(member, 'write', elsewhere).allowed).toBe(true);
    expect(withGrant(member, 'admin', null).allowed).toBe(false);
  });

  describe('a contractor', () => {
    const dana = principalWith('contractor');

    it('reads everything, everywhere, with no grants at all', () => {
      // The design rule from the top of authorize.ts. If this test ever fails because somebody
      // added a read restriction, read that comment before changing this test.
      expect(rolePolicy([])(dana, 'read', node).allowed).toBe(true);
      expect(rolePolicy([])(dana, 'read', elsewhere).allowed).toBe(true);
      expect(rolePolicy([])(dana, 'read', null).allowed).toBe(true);
    });

    it('posts everywhere, with no grants at all', () => {
      expect(rolePolicy([])(dana, 'post', node).allowed).toBe(true);
      expect(rolePolicy([])(dana, 'post', elsewhere).allowed).toBe(true);
      expect(rolePolicy([])(dana, 'post', null).allowed).toBe(true);
    });

    it('is denied write and assign with no grants, and the reason says why', () => {
      for (const action of ['write', 'assign'] as Action[]) {
        const decision = rolePolicy([])(dana, action, node);
        expect(decision.allowed, action).toBe(false);
        expect(decision.reason).toContain('no path grants');
        expect(decision.reason).toContain(node.path);
      }
    });

    it('is allowed write inside a granted subtree and denied outside it', () => {
      const policy = rolePolicy([grant('Game.Audio', ['write'])]);
      expect(policy(dana, 'write', node).allowed).toBe(true);
      expect(policy(dana, 'write', fakeNode('Game.Audio')).allowed).toBe(true);
      expect(policy(dana, 'write', elsewhere).allowed).toBe(false);
      // A sibling whose path merely shares a prefix string is not below it. `Game.AudioTools`
      // starts with `Game.Audio` as text and is a different subtree.
      expect(policy(dana, 'write', fakeNode('Game.AudioTools')).allowed).toBe(false);
    });

    it('is held to the verbs the grant actually carries', () => {
      const policy = rolePolicy([grant('Game.Audio', ['write'])]);
      expect(policy(dana, 'write', node).allowed).toBe(true);
      const denied = policy(dana, 'assign', node);
      expect(denied.allowed).toBe(false);
      expect(denied.reason).toContain('none of their path grants');
    });

    it('is denied write over the whole tree, because no grant covers "everywhere"', () => {
      // `node === null` is creating a root, or any operation not about one node. A contractor
      // with a grant on every existing subtree still may not do that.
      const policy = rolePolicy([grant('Game', ['write', 'assign'])]);
      const decision = policy(dana, 'write', null);
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toContain('whole tree');
    });

    it('is denied admin even holding a grant that names admin', () => {
      // `GRANTABLE_ACTIONS` admits `admin` for a node-scoped administrative action that does not
      // exist yet; every admin call site passes `node: null`. Refusing is the honest answer.
      const policy = rolePolicy([grant('Game', ['admin', 'write'])]);
      expect(policy(dana, 'admin', null).allowed).toBe(false);
      expect(policy(dana, 'admin', node).allowed).toBe(false);
    });

    it('takes the union of several grants', () => {
      const policy = rolePolicy([grant('Game.Audio', ['write']), grant('Tech', ['assign'])]);
      expect(policy(dana, 'write', node).allowed).toBe(true);
      expect(policy(dana, 'assign', elsewhere).allowed).toBe(true);
      expect(policy(dana, 'assign', node).allowed).toBe(false);
      expect(policy(dana, 'write', elsewhere).allowed).toBe(false);
    });

    it('always states a reason, for allows as well as denials', () => {
      const policy = rolePolicy([grant('Game.Audio', ['write'])]);
      for (const action of ALL_ACTIONS) {
        expect(policy(dana, action, node).reason.length).toBeGreaterThan(0);
        expect(policy(dana, action, null).reason.length).toBeGreaterThan(0);
      }
    });
  });
});
