import { z } from 'zod';
import { uuidSchema } from './primitives.js';

/**
 * The append-only event log is the spine for realtime, integrations, and agent legibility
 * (§2, §7.4). Every mutation in `packages/core` writes one row in the same transaction as the
 * write it describes, so there is no window in which the log and the tables disagree.
 *
 * `event.kind` is text in the database, not an enum: plugins will add kinds and an enum means a
 * migration. This list is the core vocabulary and adapters should treat unknown kinds as
 * forward-compatible rather than as errors.
 */
export const EVENT_KINDS = [
  'node.created',
  'node.updated',
  'node.moved',
  'node.archived',
  'node.unarchived',
  'state.changed',
  'facet.set',
  'facet.removed',
  'edge.created',
  'edge.deleted',
  'message.posted',
] as const;
export const eventKindSchema = z.enum(EVENT_KINDS);
export type EventKind = z.infer<typeof eventKindSchema>;

export const eventSchema = z.object({
  /**
   * Monotonic cursor. Every client — the web app's snapshot sync, an agent's `changelog` poll,
   * a reconnecting WebSocket — resumes from a `seq` it has already seen.
   */
  seq: z.bigint(),
  at: z.date(),
  actorId: uuidSchema.nullable(),
  nodeId: uuidSchema.nullable(),
  kind: z.string().min(1),
  payload: z.record(z.unknown()),
});
export type Event = z.infer<typeof eventSchema>;

export const listEventsOptionsSchema = z.object({
  /** Exclusive lower bound. Omit to start from the beginning of the log. */
  afterSeq: z.bigint().optional(),
  /** Restrict to a node and, optionally, everything beneath it. */
  nodeId: uuidSchema.optional(),
  limit: z.number().int().min(1).max(1000).default(100),
});
export type ListEventsOptions = z.infer<typeof listEventsOptionsSchema>;
