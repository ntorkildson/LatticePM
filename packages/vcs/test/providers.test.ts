import { vcsCapabilitiesSchema, vcsHealthSchema, type VcsEvent } from '@lattice/schema';
import { describe, expect, it } from 'vitest';
import { NotImplementedError } from '../src/errors.js';
import type { VcsProvider } from '../src/provider.js';
import {
  DiversionVcsProvider,
  GitVcsProvider,
  LoreVcsProvider,
  MemoryVcsProvider,
  PerforceVcsProvider,
} from '../src/providers/index.js';

const stubs: { name: string; provider: VcsProvider }[] = [
  { name: 'git', provider: new GitVcsProvider({ host: 'github', repo: 'studio/game' }) },
  { name: 'lore', provider: new LoreVcsProvider({ host: 'lore.studio.local', repo: 'game' }) },
  {
    name: 'perforce',
    provider: new PerforceVcsProvider({ port: 'ssl:perforce:1666', depotPath: '//depot/main/...' }),
  },
  { name: 'diversion', provider: new DiversionVcsProvider({ repo: 'studio-game' }) },
];

const all: { name: string; provider: VcsProvider }[] = [
  ...stubs,
  { name: 'memory', provider: new MemoryVcsProvider() },
];

describe.each(all)('$name satisfies VcsProvider', ({ provider }) => {
  it('exposes every interface member', () => {
    expect(typeof provider.id).toBe('string');
    expect(provider.id.length).toBeGreaterThan(0);
    for (const member of [
      'capabilities',
      'subscribe',
      'getChange',
      'listChanges',
      'resolveChangedPaths',
      'healthCheck',
    ] as const) {
      expect(typeof provider[member]).toBe('function');
    }
  });

  it('declares capabilities that parse against the schema', () => {
    const parsed = vcsCapabilitiesSchema.safeParse(provider.capabilities());
    expect(parsed.success).toBe(true);
  });

  it('answers healthCheck without throwing', async () => {
    const health = await provider.healthCheck();
    expect(vcsHealthSchema.safeParse(health).success).toBe(true);
  });

  it('returns an async iterable from subscribe', () => {
    const stream = provider.subscribe();
    expect(typeof stream[Symbol.asyncIterator]).toBe('function');
  });

  it('declares capabilities that are internally consistent', () => {
    const capabilities = provider.capabilities();
    // A webhook receiver that does not say how it verifies deliveries is an open write endpoint.
    if (capabilities.transport === 'webhook') {
      expect(capabilities.webhookVerification).not.toBeNull();
    } else {
      expect(capabilities.webhookVerification).toBeNull();
    }
    // If paths do not arrive with the event, there has to be a way to get them.
    if (!capabilities.pathsWithEvent) {
      expect(capabilities.resolvePaths).toBe(true);
    }
    // Anything that cannot resume has to offer history, or a restart loses changes for good.
    if (capabilities.resume === 'none') {
      expect(capabilities.listHistory).toBe(true);
    }
    // `reportsRef` is what makes a per-ref ordinal interpretable.
    if (capabilities.ordinal === 'per-ref') {
      expect(capabilities.reportsRef).toBe(true);
    }
  });
});

describe.each(stubs)('$name is an honest stub', ({ provider }) => {
  it('throws NotImplementedError from subscribe on first iteration', async () => {
    await expect(
      (async () => {
        const seen: VcsEvent[] = [];
        for await (const event of provider.subscribe()) seen.push(event);
      })(),
    ).rejects.toThrow(NotImplementedError);
  });

  it.each(['getChange', 'listChanges', 'resolveChangedPaths'] as const)(
    'throws NotImplementedError from %s',
    async (member) => {
      const call =
        member === 'getChange'
          ? provider.getChange('any')
          : member === 'listChanges'
            ? provider.listChanges()
            : provider.resolveChangedPaths('any');
      await expect(call).rejects.toThrow(NotImplementedError);
    },
  );

  it('names the operation and the provider in the error', async () => {
    await expect(provider.getChange('x')).rejects.toMatchObject({
      name: 'NotImplementedError',
      operation: 'getChange',
      providerId: provider.id,
    });
  });

  it('reports itself unavailable rather than throwing from healthCheck', async () => {
    const health = await provider.healthCheck();
    expect(health.status).toBe('unavailable');
    expect(health.detail).toContain('stub provider');
  });
});

describe('capability matrix — the research, asserted', () => {
  it('lore is a resumable-ish gRPC stream with no email and a per-branch ordinal', () => {
    const capabilities = new LoreVcsProvider({ host: 'h', repo: 'r' }).capabilities();
    expect(capabilities).toMatchObject({
      transport: 'stream',
      pathsWithEvent: false,
      reportsLocks: true,
      reportsRefEvents: true,
      ordinal: 'per-ref',
      authorEmail: false,
      // Lore's server hooks need the Rust server recompiled, so webhooks are not on the table.
      webhookVerification: null,
      requiresServerConfig: false,
    });
  });

  it('perforce polls, resumes exactly from a changelist number, and needs no server access', () => {
    const capabilities = new PerforceVcsProvider({
      port: 'p',
      depotPath: '//d/...',
    }).capabilities();
    expect(capabilities).toMatchObject({
      transport: 'poll',
      resume: 'exact',
      pathsWithEvent: false,
      ordinal: 'global',
      requiresServerConfig: false,
    });
  });

  it('git is webhook-driven, HMAC-verified, and has no ordinal', () => {
    const capabilities = new GitVcsProvider({ host: 'github', repo: 'o/r' }).capabilities();
    expect(capabilities).toMatchObject({
      transport: 'webhook',
      webhookVerification: 'hmac',
      ordinal: 'none',
      reportsLocks: false,
      requiresServerConfig: true,
    });
  });

  it('diversion is hosted SaaS webhooks needing no studio server access', () => {
    const capabilities = new DiversionVcsProvider({ repo: 'r' }).capabilities();
    expect(capabilities).toMatchObject({
      transport: 'webhook',
      webhookVerification: 'hmac',
      requiresServerConfig: false,
    });
  });

  it('no two backends share the same capability profile', () => {
    // If they did, one of them is being described lazily rather than honestly.
    const profiles = stubs.map(({ provider }) => JSON.stringify(provider.capabilities()));
    expect(new Set(profiles).size).toBe(stubs.length);
  });

  it('gives every provider a distinct id derived from its config', () => {
    const ids = all.map(({ provider }) => provider.id);
    expect(new Set(ids).size).toBe(all.length);
  });
});
