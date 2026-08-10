import pg from 'pg';
import { z } from 'zod';

/**
 * `LISTEN/NOTIFY` fanout.
 *
 * A trigger on `event` calls `pg_notify` inside the transaction that wrote the row (migration
 * 0003). Postgres queues the notification and delivers it *on commit*, which is the property
 * that makes this correct rather than merely convenient: there is no window where a listener
 * sees an event whose write later rolled back, and no window where it sees one before the row is
 * visible to a reader. No outbox table, no poller, no dual write.
 *
 * The notification carries an ENVELOPE, never the event body. `pg_notify` is capped at 8000
 * bytes and an event payload is unbounded — a plugin's event kind, a large `ext` diff — so the
 * cap would be an outage waiting for the first big payload. The envelope carries `seq` and the
 * consumer fetches the rest, which costs one indexed lookup and removes the limit from the
 * design.
 *
 * The connection is a dedicated `pg.Client` and not a pool checkout, because `LISTEN` is
 * session state: a pooled connection returned between notifications stops listening without
 * saying so.
 */

const CHANNEL = 'lattice_event';

const envelopePayloadSchema = z.object({
  seq: z.string().regex(/^\d+$/),
  kind: z.string(),
  node_id: z.string().nullable(),
  actor_id: z.string().nullable(),
  at: z.string(),
  path: z.string().nullable().optional(),
});

export interface EventEnvelope {
  seq: bigint;
  kind: string;
  nodeId: string | null;
  actorId: string | null;
  at: string;
  /** The node's path at notify time. Absent only if the envelope had to be trimmed. */
  path: string | null;
}

export type EnvelopeListener = (envelope: EventEnvelope) => void;
/** Fired after a dropped listener reconnects: subscribers must assume they missed events. */
export type ResyncListener = () => void;

export interface EventBusOptions {
  connectionString: string;
  /** Backoff for a dropped listener. Bounded so a long outage does not become a long silence. */
  reconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  onError?: (error: unknown) => void;
}

export class EventBus {
  readonly #options: EventBusOptions;
  readonly #listeners = new Set<EnvelopeListener>();
  readonly #resyncListeners = new Set<ResyncListener>();
  #client: pg.Client | null = null;
  #stopped = false;
  #reconnectTimer: NodeJS.Timeout | null = null;
  #delay: number;

  constructor(options: EventBusOptions) {
    this.#options = options;
    this.#delay = options.reconnectDelayMs ?? 250;
  }

  onEvent(listener: EnvelopeListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * Called after the listener reconnects.
   *
   * A socket subscriber responds by replaying from its last delivered `seq` over the ordinary
   * event log, which is the same code path a reconnecting client uses. That is why the gap is
   * survivable at all: there is one catch-up mechanism, and it does not care what caused the
   * gap.
   */
  onResync(listener: ResyncListener): () => void {
    this.#resyncListeners.add(listener);
    return () => this.#resyncListeners.delete(listener);
  }

  async start(): Promise<void> {
    this.#stopped = false;
    await this.#connect();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#reconnectTimer !== null) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    const client = this.#client;
    this.#client = null;
    if (client !== null) {
      client.removeAllListeners();
      await client.end().catch(() => undefined);
    }
  }

  async #connect(): Promise<void> {
    const client = new pg.Client({ connectionString: this.#options.connectionString });
    client.on('notification', (message) => {
      if (message.channel !== CHANNEL || message.payload === undefined) return;
      const envelope = this.#parse(message.payload);
      if (envelope === null) return;
      for (const listener of this.#listeners) {
        try {
          listener(envelope);
        } catch (error) {
          this.#options.onError?.(error);
        }
      }
    });
    client.on('error', (error) => {
      this.#options.onError?.(error);
      void this.#scheduleReconnect();
    });

    await client.connect();
    await client.query(`LISTEN ${CHANNEL}`);
    this.#client = client;
    this.#delay = this.#options.reconnectDelayMs ?? 250;
  }

  async #scheduleReconnect(): Promise<void> {
    if (this.#stopped || this.#reconnectTimer !== null) return;

    const client = this.#client;
    this.#client = null;
    if (client !== null) {
      client.removeAllListeners();
      await client.end().catch(() => undefined);
    }

    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      void this.#connect().then(
        () => {
          for (const listener of this.#resyncListeners) {
            try {
              listener();
            } catch (error) {
              this.#options.onError?.(error);
            }
          }
        },
        (error: unknown) => {
          this.#options.onError?.(error);
          this.#delay = Math.min(this.#delay * 2, this.#options.maxReconnectDelayMs ?? 10_000);
          void this.#scheduleReconnect();
        },
      );
    }, this.#delay);
  }

  #parse(payload: string): EventEnvelope | null {
    let json: unknown;
    try {
      json = JSON.parse(payload);
    } catch (error) {
      this.#options.onError?.(error);
      return null;
    }

    const parsed = envelopePayloadSchema.safeParse(json);
    if (!parsed.success) {
      this.#options.onError?.(parsed.error);
      return null;
    }

    return {
      seq: BigInt(parsed.data.seq),
      kind: parsed.data.kind,
      nodeId: parsed.data.node_id,
      actorId: parsed.data.actor_id,
      at: parsed.data.at,
      path: parsed.data.path ?? null,
    };
  }
}
