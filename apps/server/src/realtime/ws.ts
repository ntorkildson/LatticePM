import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import {
  encodeEvent,
  wsClientFrameSchema,
  type Event,
  type Principal,
  type WsServerFrame,
  type WsSubscribeFrame,
} from '@lattice/schema';
import { extractBearer } from '../auth.js';
import { formatZodError } from '../errors.js';
import type { AppDeps } from '../deps.js';
import type { EventEnvelope } from './bus.js';

/**
 * The realtime endpoint (§7.4).
 *
 * One socket. A client authenticates, subscribes to everything / one node / a subtree, and
 * receives the *same* event objects `GET /events` returns. That sameness is the entire reconnect
 * story: no sync protocol, no reconciliation, one cursor. An agent that wakes up hourly is a
 * client that has been disconnected for an hour.
 *
 * Catch-up is server-side too. A subscription carrying `afterSeq` is replayed from the log
 * before any live event is delivered, and live events that arrive during that replay are
 * buffered and then filtered by `seq`, so a client sees each event once, in order, whether it
 * was replayed or pushed.
 *
 * What the socket deliberately does not do is carry the notification payload. The trigger sends
 * an envelope because `pg_notify` is capped at 8000 bytes; the server hydrates the full event by
 * `seq` before fanning it out, so the cap constrains the transport and never the API.
 */

const REPLAY_PAGE = 500;
/** Notifications are coalesced for this long before hydration, so a burst is one query. */
const HYDRATION_BATCH_MS = 2;

type Scope = WsSubscribeFrame['scope'];

/** Bounded so a long-lived socket's dedupe set cannot grow without limit. */
const DEDUPE_WINDOW = 4096;

interface Subscription {
  id: string;
  scope: Scope;
  /** Highest `seq` delivered. The resume point after a listener drop. */
  lastSeq: bigint | null;
  /** The cursor the client subscribed with: it already has everything at or below this. */
  floorSeq: bigint | null;
  /**
   * Recently delivered sequence numbers, for exact deduplication.
   *
   * A high-water mark would be simpler and would be wrong. `seq` is assigned when a row is
   * inserted and notifications arrive in *commit* order, so two concurrent writers can produce
   * an event with a lower `seq` arriving second. Dropping everything at or below the maximum
   * would silently discard that event forever. Comparing against what was actually sent handles
   * both duplicates and out-of-order arrival.
   */
  delivered: Set<string>;
  replaying: boolean;
  buffer: Event[];
}

function alreadyDelivered(subscription: Subscription, seq: bigint): boolean {
  if (subscription.floorSeq !== null && seq <= subscription.floorSeq) return true;
  return subscription.delivered.has(seq.toString());
}

function markDelivered(subscription: Subscription, seq: bigint): void {
  subscription.delivered.add(seq.toString());
  if (subscription.delivered.size > DEDUPE_WINDOW) {
    subscription.delivered = new Set([...subscription.delivered].slice(-DEDUPE_WINDOW / 2));
  }
  if (subscription.lastSeq === null || seq > subscription.lastSeq) subscription.lastSeq = seq;
}

class Connection {
  readonly subscriptions = new Map<string, Subscription>();
  #nextId = 1;

  constructor(
    readonly socket: WebSocket,
    readonly principal: Principal,
  ) {}

  send(frame: WsServerFrame): void {
    if (this.socket.readyState !== this.socket.OPEN) return;
    this.socket.send(JSON.stringify(frame));
  }

  nextSubscriptionId(): string {
    return `sub-${this.#nextId++}`;
  }
}

function matches(scope: Scope, envelope: EventEnvelope): boolean {
  switch (scope.mode) {
    case 'all':
      return true;
    case 'node':
      return envelope.nodeId === scope.nodeId;
    case 'subtree':
      // Prefix match on the node's path *at notify time*. A node moved out of the subtree stops
      // matching from its move onward, which is what a subscriber to that subtree means.
      return (
        envelope.path !== null &&
        (envelope.path === scope.path || envelope.path.startsWith(`${scope.path}.`))
      );
  }
}

export class WebSocketHub {
  readonly #connections = new Set<Connection>();
  readonly #deps: AppDeps;
  #pending = new Map<
    string,
    { seq: bigint; targets: { connection: Connection; ids: string[] }[] }
  >();
  #flushTimer: NodeJS.Timeout | null = null;
  /**
   * Flushes run one at a time, in the order they were scheduled.
   *
   * Without this chain, two batches hydrate concurrently and can finish in either order — which
   * showed up immediately as an event delivered after a later one and then discarded. Hydration
   * is a single indexed read, so serialising it costs nothing worth measuring.
   */
  #flushChain: Promise<void> = Promise.resolve();
  #detach: (() => void)[] = [];

  constructor(deps: AppDeps) {
    this.#deps = deps;
    if (deps.bus !== null) {
      this.#detach.push(deps.bus.onEvent((envelope) => this.#onEnvelope(envelope)));
      this.#detach.push(deps.bus.onResync(() => void this.#resyncAll()));
    }
  }

  get connectionCount(): number {
    return this.#connections.size;
  }

  close(): void {
    for (const detach of this.#detach) detach();
    this.#detach = [];
    if (this.#flushTimer !== null) clearTimeout(this.#flushTimer);
    for (const connection of this.#connections)
      connection.socket.close(1001, 'server shutting down');
    this.#connections.clear();
  }

  async attach(socket: WebSocket, principal: Principal): Promise<void> {
    const connection = new Connection(socket, principal);
    this.#connections.add(connection);

    socket.on('close', () => this.#connections.delete(connection));
    socket.on('error', () => this.#connections.delete(connection));
    socket.on('message', (raw: Buffer | string) => {
      void this.#onMessage(connection, raw.toString());
    });

    const seq = await this.#deps.service.maxEventSeq(principal);
    connection.send({
      type: 'ready',
      principalId: principal.id,
      seq: seq === null ? null : seq.toString(),
    });
  }

  async #onMessage(connection: Connection, raw: string): Promise<void> {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      connection.send({ type: 'error', code: 'validation', message: 'frame is not valid JSON' });
      return;
    }

    const parsed = wsClientFrameSchema.safeParse(json);
    if (!parsed.success) {
      connection.send({
        type: 'error',
        code: 'validation',
        message: formatZodError(parsed.error),
      });
      return;
    }

    const frame = parsed.data;
    if (frame.type === 'ping') {
      connection.send({ type: 'pong' });
      return;
    }

    if (frame.type === 'unsubscribe') {
      connection.subscriptions.delete(frame.id);
      connection.send({ type: 'unsubscribed', id: frame.id });
      return;
    }

    await this.#subscribe(connection, frame);
  }

  async #subscribe(connection: Connection, frame: WsSubscribeFrame): Promise<void> {
    const id = frame.id ?? connection.nextSubscriptionId();
    const floorSeq = frame.afterSeq === undefined ? null : BigInt(frame.afterSeq);
    const subscription: Subscription = {
      id,
      scope: frame.scope,
      lastSeq: floorSeq,
      floorSeq,
      delivered: new Set(),
      replaying: frame.afterSeq !== undefined,
      buffer: [],
    };
    connection.subscriptions.set(id, subscription);

    if (frame.afterSeq === undefined) {
      connection.send({
        type: 'subscribed',
        id,
        replayedThrough: null,
        replayed: 0,
        truncated: false,
      });
      return;
    }

    try {
      const replayed = await this.#replay(connection, subscription, BigInt(frame.afterSeq));
      connection.send({
        type: 'subscribed',
        id,
        replayedThrough: subscription.lastSeq === null ? null : subscription.lastSeq.toString(),
        replayed: replayed.count,
        truncated: replayed.truncated,
      });
    } catch (error) {
      connection.subscriptions.delete(id);
      connection.send({
        type: 'error',
        id,
        code: 'internal',
        message: error instanceof Error ? error.message : 'replay failed',
      });
      return;
    } finally {
      subscription.replaying = false;
    }

    // Anything that arrived mid-replay, minus what the replay already delivered.
    const buffered = subscription.buffer;
    subscription.buffer = [];
    buffered.sort((a, b) => (a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0));
    for (const event of buffered) {
      if (alreadyDelivered(subscription, event.seq)) continue;
      markDelivered(subscription, event.seq);
      connection.send({
        type: 'event',
        subscriptions: [subscription.id],
        event: encodeEvent(event),
      });
    }
  }

  async #replay(
    connection: Connection,
    subscription: Subscription,
    afterSeq: bigint,
  ): Promise<{ count: number; truncated: boolean }> {
    const scope = subscription.scope;
    const filter =
      scope.mode === 'node'
        ? { nodeId: scope.nodeId }
        : scope.mode === 'subtree'
          ? await this.#subtreeFilter(connection.principal, scope.path)
          : {};

    const events = await this.#deps.service.listEvents(connection.principal, {
      afterSeq,
      limit: REPLAY_PAGE,
      ...filter,
    });

    for (const event of events) {
      markDelivered(subscription, event.seq);
      connection.send({
        type: 'event',
        subscriptions: [subscription.id],
        event: encodeEvent(event),
      });
    }

    return { count: events.length, truncated: events.length === REPLAY_PAGE };
  }

  /**
   * Replay for a subtree subscription.
   *
   * Core filters the log by node id with an optional descendant walk, so the path is resolved to
   * an id once and the walk happens in SQL. A path that no longer resolves yields an unfiltered
   * empty replay rather than an error: the subtree may not exist yet, and a client subscribing
   * ahead of a create is a normal thing for an agent to do.
   */
  async #subtreeFilter(
    principal: Principal,
    path: string,
  ): Promise<{ nodeId?: string; includeSubtree?: boolean }> {
    try {
      const resolved = await this.#deps.service.getNode(principal, { path });
      return { nodeId: resolved.node.id, includeSubtree: true };
    } catch {
      return { nodeId: '00000000-0000-0000-0000-000000000000', includeSubtree: true };
    }
  }

  #onEnvelope(envelope: EventEnvelope): void {
    const targets: { connection: Connection; ids: string[] }[] = [];
    for (const connection of this.#connections) {
      const ids: string[] = [];
      for (const subscription of connection.subscriptions.values()) {
        if (matches(subscription.scope, envelope)) ids.push(subscription.id);
      }
      if (ids.length > 0) targets.push({ connection, ids });
    }
    if (targets.length === 0) return;

    const key = envelope.seq.toString();
    const existing = this.#pending.get(key);
    if (existing === undefined) {
      this.#pending.set(key, { seq: envelope.seq, targets });
    } else {
      existing.targets.push(...targets);
    }

    if (this.#flushTimer === null) {
      this.#flushTimer = setTimeout(() => {
        this.#flushChain = this.#flushChain.then(() => this.#flush()).catch(() => undefined);
      }, HYDRATION_BATCH_MS);
      this.#flushTimer.unref?.();
    }
  }

  async #flush(): Promise<void> {
    this.#flushTimer = null;
    const pending = this.#pending;
    this.#pending = new Map();
    if (pending.size === 0) return;

    const seqs = [...pending.values()].map((entry) => entry.seq).sort((a, b) => (a < b ? -1 : 1));

    let events: Event[];
    try {
      // Any connected principal can read the log, and hydration is a read of rows the
      // subscribers have already been authorised for by their subscription. Using the first
      // connection's principal keeps the authorize() seam on the path rather than bypassing it.
      const principal = [...this.#connections][0]?.principal;
      if (principal === undefined) return;
      events = await this.#deps.service.getEventsBySeq(principal, seqs);
    } catch {
      return;
    }

    for (const event of events) {
      const entry = pending.get(event.seq.toString());
      if (entry === undefined) continue;
      const encoded = encodeEvent(event);
      for (const target of entry.targets) {
        const live = target.ids.filter((id) => {
          const subscription = target.connection.subscriptions.get(id);
          if (subscription === undefined) return false;
          if (subscription.replaying) {
            subscription.buffer.push(event);
            return false;
          }
          if (alreadyDelivered(subscription, event.seq)) return false;
          markDelivered(subscription, event.seq);
          return true;
        });
        if (live.length > 0) {
          target.connection.send({ type: 'event', subscriptions: live, event: encoded });
        }
      }
    }
  }

  /** After a listener reconnect, every subscription replays from where it left off. */
  async #resyncAll(): Promise<void> {
    for (const connection of this.#connections) {
      for (const subscription of connection.subscriptions.values()) {
        if (subscription.lastSeq === null) continue;
        subscription.replaying = true;
        try {
          await this.#replay(connection, subscription, subscription.lastSeq);
        } catch {
          // Nothing useful to do here: the client still has its own cursor and the `seq` on
          // every delivered event, so it can catch up over HTTP.
        } finally {
          subscription.replaying = false;
        }
      }
    }
  }
}

/**
 * Register `/ws`.
 *
 * Authentication accepts `Authorization: Bearer` and `?token=`. The query parameter exists
 * because the browser WebSocket API cannot set headers — there is no way around it that does not
 * involve a subprotocol hack — and it is accepted *only* here, never on an HTTP route.
 */
export function registerWebSocket(app: FastifyInstance, deps: AppDeps): WebSocketHub {
  const hub = new WebSocketHub(deps);

  app.get('/ws', { websocket: true }, (socket: WebSocket, request: FastifyRequest) => {
    const query = request.query as Record<string, unknown> | undefined;
    const queryToken = typeof query?.['token'] === 'string' ? (query['token'] as string) : null;
    const credential = extractBearer(request.headers.authorization) ?? queryToken;

    void deps.authenticator.authenticate(credential).then(
      async (principal) => {
        await hub.attach(socket, principal);
      },
      (error: unknown) => {
        const message = error instanceof Error ? error.message : 'authentication failed';
        if (socket.readyState === socket.OPEN) {
          socket.send(
            JSON.stringify({
              type: 'error',
              code: 'unauthenticated',
              message,
            } satisfies WsServerFrame),
          );
        }
        // 4401: application-defined, mirroring HTTP 401. The RFC reserves 4000-4999 for exactly
        // this, and a client needs to tell "bad credential, do not retry" from a network drop.
        socket.close(4401, 'unauthenticated');
      },
    );
  });

  app.addHook('onClose', async () => {
    hub.close();
  });

  return hub;
}
