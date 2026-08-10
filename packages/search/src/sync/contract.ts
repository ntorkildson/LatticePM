import type { NodeDelta, NodeDeltaPage, NodeSnapshot } from '@lattice/schema';

/**
 * The seam between the client index and the server.
 *
 * The HTTP and WebSocket adapters are built in `apps/server` by another workstream, so this
 * package does not call them. It defines what it needs instead, and `SnapshotSync` is written
 * against this interface — which is also how the browser gets a test suite that does not need a
 * server, and how a future Electron or CLI client can feed the same index from somewhere else.
 *
 * ## The routes this expects
 *
 * `GET /search/snapshot` → `nodeSnapshotSchema`
 *   The whole node corpus, columnar, plus the `event.seq` it was built at. Built from `node`
 *   joined to `principal` for the two handles; `facets_resolved` verbatim; `updatedAt` as epoch
 *   milliseconds. Archived nodes are included — the client filters them, because "include
 *   archived" is a per-query toggle and a round trip for it would defeat the point.
 *
 * `GET /search/deltas?after=<seq>&limit=<n>` → `nodeDeltaPageSchema`
 *   Deltas with `prevSeq > after`, in order. Each delta carries the version it applies after.
 *   When `after` is below what the server can replay, it answers `resyncRequired: true` with
 *   `retentionFloor` set, and the client re-snapshots. A server with no retention limit — which
 *   is the M1 posture, since the `event` table is append-only and nothing deletes from it — can
 *   answer `resyncRequired: false` always and never think about this again.
 *
 * `WS /ws`, existing subscription frames → `nodeDeltaSchema` payloads
 *   The same delta shape as the HTTP replay, so there is one vocabulary and no separate sync
 *   protocol (§7.4). A dropped socket reconnects, replays over HTTP from its last `seq`, and
 *   resubscribes.
 *
 * ## What the server must guarantee
 *
 * `prevSeq` on a delta equals the `seq` of the delta immediately before it. That is the only
 * invariant `SnapshotSync` relies on, and it is what makes gap detection exact given that
 * `event.seq` is monotonic but not gapless (see `docs/decisions.md`).
 */
export interface SnapshotTransport {
  fetchSnapshot(signal?: AbortSignal): Promise<NodeSnapshot>;
  fetchDeltas(afterSeq: bigint, limit: number, signal?: AbortSignal): Promise<NodeDeltaPage>;
  /**
   * Optional live feed. Returns an unsubscribe function. Without it, `SnapshotSync` still works
   * — it just only advances when someone calls `catchUp()`.
   */
  subscribe?(onDelta: (delta: NodeDelta) => void): () => void;
}
