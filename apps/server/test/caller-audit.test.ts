import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * A STRUCTURAL GUARD, NOT A BEHAVIOURAL TEST. It reads the source rather than running it.
 *
 * Every `LatticeService` method takes an `Actor`, which is `Principal | Caller`. A bare
 * `Principal` is a legal `Actor` and means "no attenuation" — which is exactly right for a
 * session and for dev mode, and exactly wrong for a bearer token that carried a path scope.
 * The failure mode is therefore invisible in the worst possible way:
 *
 *     deps.service.archiveNode(caller.principal, …)   // compiles. Silently unscoped.
 *     deps.service.archiveNode(caller, …)             // compiles. Correct.
 *
 * No type error, no exception, no log line — just a token whose scope stopped applying. A
 * behavioural test catches it only for the routes somebody thought to write one for, and there
 * are sixty-odd call sites. So this checks every one of them at once, by reading them.
 *
 * `RouteContext` deliberately has no `principal` field, which is what makes the mistake require
 * eleven extra characters instead of being the shorter thing to type. This is the second half of
 * that: the eleven characters are also a build failure.
 */

const SRC = fileURLToPath(new URL('../src', import.meta.url));

/**
 * `LatticeService` methods that take no actor at all.
 *
 * Three, and each has a reason: `isInstanceClaimed` answers a pre-sign-in probe, and `register`
 * and `login` PRODUCE a credential and so cannot require one. Adding to this list is a decision
 * about authentication, which is why it is a list and not a heuristic.
 */
const ACTORLESS = new Set(['isInstanceClaimed', 'register', 'login']);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return full.endsWith('.ts') ? [full] : [];
  });
}

interface CallSite {
  file: string;
  line: number;
  method: string;
  firstArgument: string;
}

/** Every `…service.method(` in `apps/server/src`, with the first token of its first argument. */
function serviceCallSites(): CallSite[] {
  const sites: CallSite[] = [];
  // `[\s\S]` so a call whose arguments are wrapped onto the next line is found too — several of
  // the chat and node routes are formatted that way, and they are call sites like any other.
  const pattern = /service\.(\w+)\(([\s\S]{0,80}?)[,)]/g;

  for (const file of sourceFiles(SRC)) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(pattern)) {
      const before = text.slice(0, match.index);
      sites.push({
        file: file.slice(SRC.length + 1),
        line: before.split('\n').length,
        method: match[1]!,
        firstArgument: (match[2] ?? '').trim(),
      });
    }
  }
  return sites;
}

describe('every service call site carries the whole caller', () => {
  it('finds the call sites at all, so a passing suite means something', () => {
    const sites = serviceCallSites();
    // If a refactor renames `deps.service` or reformats every call, this number collapses and
    // the guard silently stops guarding. A floor is cheap insurance against a vacuous pass.
    expect(sites.length).toBeGreaterThan(50);
  });

  it('never passes `.principal` where a `Caller` is in scope', () => {
    const degraded = serviceCallSites().filter((site) => site.firstArgument.endsWith('.principal'));

    expect(
      degraded.map(
        (site) => `${site.file}:${site.line} service.${site.method}(${site.firstArgument})`,
      ),
      'a service call passing `caller.principal` drops the presenting token`s path scope. Pass `caller`.',
    ).toEqual([]);
  });

  it('passes a caller to every method that takes an actor', () => {
    const wrong = serviceCallSites().filter(
      (site) =>
        !ACTORLESS.has(site.method) &&
        site.firstArgument !== 'caller' &&
        site.firstArgument !== 'connection.caller' &&
        // `#maxSeq(caller)` and friends forward a `Caller` they were handed.
        site.firstArgument !== 'actor',
    );

    expect(
      wrong.map(
        (site) => `${site.file}:${site.line} service.${site.method}(${site.firstArgument})`,
      ),
      'a service call whose first argument is not the `Caller` either drops a scope or is a new actor-less method that belongs in ACTORLESS.',
    ).toEqual([]);
  });
});
