# @lattice/vcs

The version-control provider seam (design doc §11).

This package defines **how** Lattice talks to a version control system, and implements the pure
parts of turning a change into node attachments. It contains **no network clients**. Git, Lore,
Perforce, and Diversion ship as stubs that declare honest capabilities and throw
`NotImplementedError` from anything needing a connection; `MemoryVcsProvider` is the one complete
implementation, for tests and for the UI to develop against.

That is deliberate. The requirement was a path to implement later, not an integration — so what
exists here is the shape, and the shape is the part that is expensive to get wrong. Wiring up a
real client afterwards is a contained job; discovering after two consumers have grown around the
interface that it cannot express a gRPC stream is not.

## The two decisions the interface is built on

**1. `subscribe()` returns a stream. Webhook backends adapt to it, not the reverse.**

Lore's integration surface is a long-lived gRPC `NotificationService.Subscribe` call that yields
events until the connection drops. A webhook-shaped interface — `onChange(handler)` plus an HTTP
route — cannot express that without an inversion where the provider fakes callbacks out of a
stream it is already draining. The other direction is trivial: a webhook-native backend runs a
receiver that pushes into a queue the iterable drains, and a poller does the same on a timer.
Stream is the general case; webhook and polling are special cases of it.

**2. Every event carries a cursor, and `capabilities().resume` says what that cursor is worth.**

A stream that cannot resume after a restart is useless for an ingest worker: it either loses
changes on every deploy or re-ingests all of history. The contract is

- persist `event.cursor` **after** you have durably handled the event, then
- pass the last persisted cursor to `subscribe({ cursor })` on restart.

`resume: 'exact'` means every event after that cursor is replayed exactly once. `'at-least-once'`
means you may see an event twice and must dedupe on `change.id`. `'none'` means resume is not
possible and recovery is a `listChanges()` backfill. A provider that cannot honour a cursor
throws `CursorExpiredError` — do not retry it, backfill instead.

Three more shape decisions follow from the four backends rather than from taste:

- **Change identity is an opaque string plus an optional sortable ordinal.** Git has SHAs, Lore
  has a BLAKE3 signature _and_ a per-branch number, Perforce has a globally monotonic changelist
  integer. Nothing may parse `change.id` as a number, and `change.ordinal` is only comparable
  within the scope `capabilities().ordinal` declares.
- **Author identity is a bare provider string.** Lore's `created_by` / `committed_by` have no
  email field, so `email` is optional and never load-bearing. Mapping a provider author to a
  Lattice principal is a separate explicit step (§11, "Author mapping") — unmapped authors still
  ingest with the raw identity, because silently dropping a contractor's checkins is the failure
  mode to avoid.
- **The universal change shape is (id, author, timestamp, message, changed paths)** and even the
  paths are optional. Anything richer sits behind a capability flag.

## Capability matrix

|                      | **git**                | **lore**             | **perforce**           | **diversion** | **memory** |
| -------------------- | ---------------------- | -------------------- | ---------------------- | ------------- | ---------- |
| transport            | webhook                | stream (gRPC)        | poll                   | webhook       | stream     |
| resume               | at-least-once          | at-least-once        | **exact**              | at-least-once | **exact**  |
| paths with event     | yes (truncated)        | no                   | no                     | no            | yes        |
| resolve paths        | yes                    | yes (`RevisionDiff`) | yes (`p4 describe -s`) | yes           | yes        |
| get change by id     | yes                    | yes                  | yes                    | yes           | yes        |
| list history         | yes                    | yes                  | yes                    | yes           | yes        |
| reports locks        | no                     | **yes**              | yes                    | no            | yes        |
| ref events           | yes                    | yes                  | no                     | yes           | yes        |
| ordinal              | none (SHA)             | **per-ref**          | **global** (CL)        | none          | global     |
| author email         | yes                    | **no**               | yes                    | yes           | yes        |
| needs server config  | **yes** (hook/webhook) | no                   | no (polling)           | no            | no         |
| webhook verification | hmac                   | n/a                  | n/a                    | hmac          | n/a        |

The row that most often surprises people is Perforce: the transport everyone treats as the weak
fallback is the only one of the four with an exactly resumable cursor, because the high-water
changelist number is durable, cheap to store, and monotonic.

## Per-backend notes

Research already done. Do not redo it; do verify anything marked unverified before shipping.

### Lore

Epic Games' own version control system ([github.com/EpicGames/lore](https://github.com/EpicGames/lore),
MIT, pre-1.0, Rust). It is the VCS behind UEFN. It is **not** a Git or Perforce client and does
not speak either protocol.

- **Transport: gRPC on port 41337.** `NotificationService.Subscribe` returns a long-lived stream
  of `branch_pushed`, `branch_created`, `branch_deleted`, `resource_locked`, `resource_unlocked`.
  Map those onto `ref.updated`, `ref.created`, `ref.deleted`, `lock.acquired`, `lock.released`.
- **Changed paths need a second call:** `ThinClientService.RevisionDiff` resolves a revision to
  the paths it changed. This is why `resolveChangedPaths()` is on the interface at all.
- **Webhooks are not available.** Server-side hooks require recompiling the Rust server. Do not
  design an ingest path that assumes an outbound HTTP callback.
- **Revision identity is doubled:** a 32-byte BLAKE3 signature (→ `change.id`, hex) and a
  monotonic per-branch `number` (→ `change.ordinal`, scope `per-ref`). Sorting a mixed-branch
  list by ordinal is a bug.
- **Authors are bare strings.** No email field anywhere.
- Pre-1.0 upstream: pin the proto definitions and expect breaking changes.

### Git

- Hosted (GitHub, GitLab): provider webhook → a receiver Lattice runs. Verify signatures;
  the receiver is a public endpoint that writes to the tree.
- Self-hosted: a `post-receive` hook posts to the API. Same normalised payload.
- Push payloads carry changed paths inline but hosts truncate (GitHub sends at most 20 commits
  per push and caps file lists), so `pathsComplete: false` is common and `resolveChangedPaths()`
  must work.
- Commits are SHAs: no ordinal, and commit timestamps are author-supplied and unreliable for
  ordering.

### Perforce

- **`change-commit` trigger:** immediate and cheap, but it is a line in the server's trigger
  table and needs `super` access. Many studios on publisher- or vendor-hosted servers cannot.
- **Polling `p4 changes -l -s submitted`:** the reliable fallback. Reads from a stored high-water
  changelist, needs no server cooperation, and doubles as the backfill for whatever the trigger
  missed. Recommend the trigger, keep the poller. (§14 q5 asks the studio which is available.)
- The stub declares `transport: 'poll'` because that is the path that always works; a
  trigger-fed deployment is the same provider with a receiver in front.
- Changelists are globally monotonic integers — but `change.id` is still the string form, because
  nothing downstream may special-case one backend into parsing ids as numbers.
- Changelists routinely touch thousands of assets: never fetch the full file list eagerly.
- Shelved changelists are not submitted and must not be ingested.

### Diversion

Hosted SaaS game VCS with a REST API and config-driven outbound webhooks. Easiest of the four:
webhooks are configured in the product rather than installed on a studio server, and the REST API
covers backfill. **Its capability record is the expected shape, not a verified citation** —
`pathsWithEvent` is conservatively `false` because assuming paths arrive and being wrong means
changes silently attach to nothing, while assuming they do not costs one redundant call. Verify
against live API docs before implementing and flip it then.

## Implementing a real provider

1. **Write the config interface and the capability record first.** Fill in
   `capabilities()` honestly before writing a line of client code — every branch in the ingest
   pipeline reads it, and a capability that lies produces silent data loss rather than an error.
2. **Extend `StubVcsProvider`** and override members as you implement them. Everything you have
   not written yet keeps throwing `NotImplementedError` with a useful message, so a half-finished
   provider fails loudly instead of returning empty results.
3. **Decide what a cursor is** and write it down in the class doc. It must be durable across a
   restart and cheap to store: a Perforce high-water changelist, a webhook delivery id, a Lore
   branch + revision number. Then make `subscribe({ cursor })` resume strictly _after_ it, and
   throw `CursorExpiredError` when you cannot.
4. **Never hold credentials in this package.** Configs take a `credentialRef` / `webhookSecretRef`
   — a _name_ the host process resolves. Nothing here reads the environment or a secret store.
5. **Make `healthCheck()` non-throwing.** An unreachable server is `status: 'unavailable'` with a
   reason, so the integrations admin screen can list every backend instead of crashing on the
   first one that is not configured.
6. **Test against the interface, not the implementation.** `test/providers.test.ts` runs the
   conformance checks over every provider; add yours to the list and it inherits them.

Webhook-backed providers additionally: verify the signature before parsing, deduplicate on
delivery id, and treat the receiver as untrusted input all the way to the domain service.

## Node linkage

`linkChange()` implements §11's fallback ordering, and it is pure — no I/O, no tree access — so
it can be tested exhaustively:

1. **Explicit reference wins outright.** `#Game.Inventory.UI` inline, or a `Lattice: Game.Inventory.UI`
   trailer. "Outright" is literal: when the message names a node, path rules do not run. A human
   who wrote the reference said where the change belongs, and quietly adding three more nodes
   from depot globs makes that statement untrue.
2. **Path rules**, when there is no reference. Depot and repo globs map to nodes and facets. A
   change may attach to several nodes when it touches several mapped trees. Each changed path is
   claimed by exactly one rule — the highest-priority match, ties broken by declaration order —
   which is what makes a broad `//depot/Art/...` rule and a specific `//depot/Art/UI/...` rule
   usable together.
3. **The unattributed bucket**, when neither matches. `linkChange()` never returns an empty
   target list. The bucket is the load-bearing part: unmatched work stays visible and triageable,
   and a bucket that keeps filling up is the signal that the rules need editing.

The premise behind tier 2 is worth keeping in front of whoever edits the matcher: _artists will
not tag anything, ever_. A linkage design that only works when a commit message names a node
attributes engineering work and loses every asset checkin.

Two things linkage deliberately does **not** do, because both need the database and keeping them
out is what makes the rest exhaustively testable:

- **Resolve node paths.** A stale path resolves through `path_alias`; a target may also be a
  _pattern_ (`Game.**.UI`, from §11's worked example) that has to be expanded against the node
  corpus. Both are the caller's job. Use `globMatchDotted()` for the pattern half.
- **Map authors to principals.** `change.author` is what the provider said. The mapping table and
  the "map to principal" admin action live with the domain service.

The one hook back into the tree is optional: `linkChange({ knownNode })` takes a predicate so an
explicit reference that does not resolve — `#FF00AA` in "set the tint to #FF00AA", or a typo —
gets dropped and the change falls through to path rules instead of winning outright and landing
nowhere. The predicate is an input, so the function stays pure.

### Glob dialect

`*` within a segment, `**` across segments, `?` one character, and `...` as a synonym for `**` so
Perforce depot rules paste in verbatim. Matching is case-insensitive by default (Windows Perforce
servers, and everyone's typing). No character classes, no braces, no negation: rules are edited
in-product by whoever notices the mapping is wrong, and a dialect that needs a reference card is
a dialect nobody will edit.

## What is not here

- Any network client, credential, or transport.
- Persistence of change records. The `change` model of §11 (`files_summary`, lazy full file list)
  belongs with the domain service; this package produces the records it stores.
- Author-to-principal mapping, and node path resolution. Both need the tree.
- Posting the system-class message and creating the `implements` edge — that is the ingest
  pipeline calling `packages/core`, once the plugin API is extracted from these integrations
  rather than invented ahead of them.
