import {
  decodeEvent,
  eventPageWireSchema,
  wsServerFrameSchema,
  type Event,
  type NodeDelta,
  type WsSubscribeFrame,
} from '@lattice/schema';
import type { HttpClient } from './http.js';

/**
 * `subscribe()` — the socket, with the reconnect logic already written.
 *
 * The design doc's realtime story (§7.4) is one sentence: a client that drops the socket
 * reconnects, replays from its last cursor, and resubscribes. This is that sentence, so that
 * three later workstreams do not each write their own version of it and get the edge cases
 * differently wrong.
 *
 * What it guarantees to a caller:
 *
 *   - `onEvent` is called exactly once per event, across reconnects and catch-up. Delivery is in
 *     ascending `seq` except where the database itself hands them over out of order, which two
 *     concurrent writers can do; an event is never dropped for arriving late.
 *   - A gap in `seq` is never treated as a lost event. Sequence values are monotonic but not
 *     gapless — a rolled-back write burns one — so the cursor is "the highest seq I have seen",
 *     never "the next one I expect".
 *   - If the server's replay is truncated (more than one page of missed events), catch-up
 *     continues over HTTP while live events are buffered, then the buffer is flushed with
 *     anything already delivered filtered out by `seq`.
 *
 * The caller supplies `onEvent` and, if it cares, `onStatus`. It never sees a frame.
 */

export interface WebSocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: never) => void): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export type SubscriptionStatus =
  'connecting' | 'catching-up' | 'live' | 'reconnecting' | 'closed' | 'unauthenticated';

export interface SubscribeOptions {
  /** Defaults to everything. `{ mode: 'subtree', path: 'Game.Inventory' }` for one branch. */
  scope?: WsSubscribeFrame['scope'];
  /**
   * Resume point. Pass the `seq` of the last event you processed in a previous session and
   * nothing is missed across a restart; omit it to receive only what happens from now on.
   */
  afterSeq?: bigint;
  onEvent: (event: Event) => void;
  /**
   * Corpus changes for a client-side search index, delivered on the same socket (§6.3).
   *
   * Feed these to `LocalNodeProvider.applyDelta`, or hand the whole thing to `SnapshotSync` from
   * `@lattice/search`, which will fill a gap over HTTP and re-snapshot when it cannot. Omit the
   * callback and the frames are ignored — a client that does not keep a local index pays only
   * the bytes.
   */
  onNodeDelta?: (delta: NodeDelta) => void;
  onStatus?: (status: SubscriptionStatus) => void;
  onError?: (error: unknown) => void;
  /** Node 22 and every browser have a global `WebSocket`; override for `ws` or a test double. */
  webSocket?: WebSocketFactory;
  /** Caps the reconnect backoff. */
  maxReconnectDelayMs?: number;
  /** Set false to fail hard on the first disconnect instead of reconnecting. */
  reconnect?: boolean;
}

export interface Subscription {
  /** Highest `seq` delivered so far, or null before the first event. Safe to persist. */
  readonly lastSeq: bigint | null;
  readonly status: SubscriptionStatus;
  /** Resolves once the socket is live (after any initial catch-up). Rejects if it cannot be. */
  ready(): Promise<void>;
  close(): void;
}

const SUBSCRIPTION_ID = 'primary';
const CATCH_UP_PAGE = 500;
/** Bounded dedupe memory. Large enough to cover any realistic replay page, small enough to hold. */
const DEDUPE_WINDOW = 4096;

export function subscribe(http: HttpClient, options: SubscribeOptions): Subscription {
  const scope = options.scope ?? { mode: 'all' as const };
  const factory =
    options.webSocket ??
    ((url: string): WebSocketLike => {
      const Impl = (globalThis as { WebSocket?: new (url: string) => WebSocketLike }).WebSocket;
      if (Impl === undefined) {
        throw new Error(
          'no global WebSocket; pass `webSocket: (url) => new WS(url)` (the `ws` package on older Node)',
        );
      }
      return new Impl(url);
    });

  let socket: WebSocketLike | null = null;
  const floorSeq: bigint | null = options.afterSeq ?? null;
  let delivered = new Set<string>();
  let lastSeq: bigint | null = options.afterSeq ?? null;
  let status: SubscriptionStatus = 'connecting';
  let closed = false;
  let delay = 250;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let buffer: Event[] = [];
  let buffering = false;
  let readyResolve: (() => void) | null = null;
  let readyReject: ((error: unknown) => void) | null = null;

  const readyPromise = new Promise<void>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  // A caller that never awaits `ready()` must not take down the process on a failed connect.
  readyPromise.catch(() => undefined);

  const setStatus = (next: SubscriptionStatus): void => {
    if (status === next) return;
    status = next;
    options.onStatus?.(next);
  };

  /**
   * Deliver once, whatever order it arrives in.
   *
   * A high-water mark alone would drop a legitimately out-of-order event: `seq` is assigned at
   * insert and notifications arrive in commit order, so a lower `seq` can genuinely turn up
   * second. Dedupe on the exact value, keep the maximum as the resume cursor, and bound the set
   * so a socket open for a week does not accumulate one entry per event forever.
   */
  const deliver = (event: Event): void => {
    if (floorSeq !== null && event.seq <= floorSeq) return;
    const key = event.seq.toString();
    if (delivered.has(key)) return;
    delivered.add(key);
    if (delivered.size > DEDUPE_WINDOW) {
      delivered = new Set([...delivered].slice(-DEDUPE_WINDOW / 2));
    }
    if (lastSeq === null || event.seq > lastSeq) lastSeq = event.seq;
    options.onEvent(event);
  };

  const flushBuffer = (): void => {
    const pending = buffer;
    buffer = [];
    buffering = false;
    pending.sort((a, b) => (a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0));
    for (const event of pending) deliver(event);
  };

  /**
   * Catch up over HTTP when the socket's replay was truncated.
   *
   * The same endpoint a cold client uses, for the same reason: there is one way to read history
   * and it does not care why you fell behind.
   */
  const catchUpOverHttp = async (): Promise<void> => {
    setStatus('catching-up');
    buffering = true;
    try {
      for (;;) {
        const page = await http.request('GET', '/events', eventPageWireSchema, {
          query: {
            afterSeq: lastSeq === null ? undefined : lastSeq.toString(),
            limit: CATCH_UP_PAGE,
          },
        });
        for (const wire of page.data.events) deliver(decodeEvent(wire));
        if (page.data.events.length < CATCH_UP_PAGE) break;
      }
    } finally {
      flushBuffer();
    }
  };

  const handleFrame = (raw: string): void => {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch (error) {
      options.onError?.(error);
      return;
    }

    const parsed = wsServerFrameSchema.safeParse(json);
    if (!parsed.success) {
      options.onError?.(parsed.error);
      return;
    }

    const frame = parsed.data;
    switch (frame.type) {
      case 'ready': {
        socket?.send(
          JSON.stringify({
            type: 'subscribe',
            id: SUBSCRIPTION_ID,
            scope,
            ...(lastSeq === null ? {} : { afterSeq: lastSeq.toString() }),
          } satisfies WsSubscribeFrame),
        );
        return;
      }
      case 'subscribed': {
        // `frame.replayedThrough` is deliberately not written into `lastSeq`. The replayed
        // events are in the buffer at this point, not yet delivered; advancing the cursor here
        // would make `deliver` discard them as already-seen.
        if (frame.truncated) {
          void catchUpOverHttp().then(
            () => {
              setStatus('live');
              readyResolve?.();
            },
            (error: unknown) => {
              options.onError?.(error);
              setStatus('live');
              readyResolve?.();
            },
          );
          return;
        }
        flushBuffer();
        setStatus('live');
        readyResolve?.();
        return;
      }
      case 'event': {
        const event = decodeEvent(frame.event);
        if (buffering) buffer.push(event);
        else deliver(event);
        return;
      }
      case 'nodeDelta': {
        // Deliberately not buffered alongside events and not deduplicated here. A delta carries
        // its own ordering in `prevSeq`, and the consumer — `LocalNodeProvider.applyDelta`, or
        // `SnapshotSync` above it — already answers "applied", "stale", or "gap" for exactly
        // this reason. A second dedupe layer here could only disagree with it.
        options.onNodeDelta?.(frame.delta);
        return;
      }
      case 'error': {
        if (frame.code === 'unauthenticated') {
          closed = true;
          setStatus('unauthenticated');
          readyReject?.(new Error(frame.message));
        }
        options.onError?.(new Error(`${frame.code}: ${frame.message}`));
        return;
      }
      default:
        return;
    }
  };

  const connect = (): void => {
    if (closed) return;
    const url = socketUrl(http);
    try {
      socket = factory(url);
    } catch (error) {
      options.onError?.(error);
      readyReject?.(error);
      return;
    }

    socket.addEventListener('message', ((event: { data: unknown }) => {
      const data = event.data;
      handleFrame(typeof data === 'string' ? data : String(data));
    }) as (event: never) => void);

    socket.addEventListener('open', ((): void => {
      delay = 250;
    }) as (event: never) => void);

    socket.addEventListener('error', ((error: unknown) => {
      options.onError?.(error);
    }) as (event: never) => void);

    socket.addEventListener('close', ((event: { code?: number }): void => {
      socket = null;
      if (closed) return;
      if (event?.code === 4401) {
        closed = true;
        setStatus('unauthenticated');
        readyReject?.(new Error('websocket authentication failed'));
        return;
      }
      if (options.reconnect === false) {
        closed = true;
        setStatus('closed');
        return;
      }
      setStatus('reconnecting');
      // Buffering starts *before* the socket is back, so events that arrive during the
      // resubscribe are held until the replay has caught the client up to them.
      buffering = true;
      timer = setTimeout(() => {
        delay = Math.min(delay * 2, options.maxReconnectDelayMs ?? 10_000);
        connect();
      }, delay);
    }) as (event: never) => void);
  };

  connect();

  return {
    get lastSeq(): bigint | null {
      return lastSeq;
    },
    get status(): SubscriptionStatus {
      return status;
    },
    ready: () => readyPromise,
    close: () => {
      closed = true;
      if (timer !== null) clearTimeout(timer);
      socket?.close(1000, 'client closed');
      socket = null;
      setStatus('closed');
    },
  };
}

function socketUrl(http: HttpClient): string {
  const url = new URL(`${http.baseUrl}/ws`);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  // The browser WebSocket API cannot set an Authorization header. The server accepts the token
  // as a query parameter on this one endpoint for exactly that reason.
  if (http.token !== undefined) url.searchParams.set('token', http.token);
  return url.toString();
}
