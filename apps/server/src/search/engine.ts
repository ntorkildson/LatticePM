import type { Pool } from '@lattice/db';
import { PgMessageProvider, SearchService } from '@lattice/search';
import type { SearchEngine } from '../search-seam.js';

/**
 * The server's search engine.
 *
 * One provider in M1: messages, over Postgres. Nodes are deliberately absent from the *server*
 * engine, and that is the hybrid design rather than an omission (§6.2). The node corpus is small
 * enough to ship to the client, where `LocalNodeProvider` searches it with zero network latency
 * and a real `RegExp`; asking the server for node hits as well would add a round trip to results
 * the client already has and would answer `/regex/` differently, because Postgres regular
 * expressions are POSIX and the query language's are JavaScript's.
 *
 * `GET /search` therefore returns message hits. A UI merges them with its local node hits
 * through the same `SearchService` — the merge layer is the same class on both sides — which is
 * why this returns a service rather than the bare provider: adding a second server-side provider
 * later changes this function and nothing else.
 */
export function createSearchEngine(pool: Pool): SearchEngine {
  return new SearchService([new PgMessageProvider(pool)]);
}
