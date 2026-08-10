import { sql } from 'drizzle-orm';
import { healthSchema } from '@lattice/schema';
import type { Router } from '../http/route.js';

/**
 * Liveness and readiness, kept apart on purpose.
 *
 * `/health` answers as long as the process is running and touches nothing. `/ready` asks
 * Postgres a question and reports `503` when it cannot answer. Collapsing them into one endpoint
 * means either a restart loop whenever the database blinks, or a load balancer that keeps
 * sending traffic to a process that cannot serve it.
 */
export function registerSystemRoutes(router: Router): void {
  router.add(
    {
      method: 'GET',
      url: '/health',
      operationId: 'health',
      summary: 'Liveness probe',
      description: 'Answers if the process is up. Does not touch the database.',
      tags: ['system'],
      responses: [{ status: 200, schema: healthSchema, description: 'The process is alive.' }],
      isPublic: true,
    },
    async ({ deps }) => ({ body: { status: 'ok' as const, version: deps.config.version } }),
  );

  router.add(
    {
      method: 'GET',
      url: '/ready',
      operationId: 'ready',
      summary: 'Readiness probe',
      description:
        'Checks Postgres and reports the highest issued `event.seq`. `503` when the database is unreachable.',
      tags: ['system'],
      responses: [
        { status: 200, schema: healthSchema, description: 'Ready to serve.' },
        { status: 503, schema: healthSchema, description: 'The database is unreachable.' },
      ],
      isPublic: true,
    },
    async ({ deps }) => {
      try {
        const result = await deps.db.execute<{ seq: string | bigint | null }>(
          sql`SELECT max(seq) AS seq FROM event`,
        );
        const seq = result.rows[0]?.seq;
        return {
          body: {
            status: 'ok' as const,
            version: deps.config.version,
            database: 'up' as const,
            eventSeq: seq === null || seq === undefined ? null : seq.toString(),
          },
        };
      } catch {
        return {
          status: 503,
          body: {
            status: 'degraded' as const,
            version: deps.config.version,
            database: 'down' as const,
            eventSeq: null,
          },
        };
      }
    },
  );
}
