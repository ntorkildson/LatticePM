/**
 * `@lattice/search` — the search module.
 *
 * The rule this package exists to enforce: nothing outside it issues a raw text query, and no
 * route handler builds a `to_tsquery` string. One parser produces the AST; every provider
 * consumes the same AST; a provider that cannot express a clause declares it rather than
 * silently returning wrong results.
 *
 * What is here:
 *
 *  - `parseQuery` — the query language of §6.4, with structured diagnostics.
 *  - `SearchProvider` — the interface, and the deliverable.
 *  - `LocalNodeProvider` — the in-memory node index, with real `RegExp` and incremental deltas.
 *  - `PgMessageProvider` — server-side message search over `tsvector` and `pg_trgm`.
 *  - `SnapshotSync` — snapshot fetch and delta application, against a transport seam.
 *  - `SearchService` — the merge layer.
 */

export * from './ast.js';
export * from './types.js';
export { compileGlob, looksLikeGlob, type CompiledGlob } from './glob.js';

export { parseQuery, parseQueryStrict, type ParseResult } from './parse/parse.js';
export { QuerySyntaxError, type ParseError, type ParseErrorCode } from './parse/errors.js';
export {
  FILTERS,
  FILTER_NAMES,
  HAS_TARGETS,
  IS_VALUES,
  findFilter,
  normaliseDate,
  type FilterSpec,
} from './parse/filters.js';
export { lex, type Token, type TokenKind } from './parse/lex.js';

export {
  DEFAULT_WEIGHTS,
  compareResults,
  recencyBoost,
  titleScore,
  totalScore,
  type RankWeights,
} from './rank.js';

export { LocalNodeProvider } from './local/provider.js';
export { NodeStore } from './local/store.js';
export {
  decodeDelta,
  decodeSnapshot,
  docToRow,
  encodeSnapshot,
  rowToDoc,
  type DecodedSnapshot,
} from './local/snapshot.js';

export { PgMessageProvider, type SqlExecutor } from './pg/message-provider.js';
export {
  planQuery,
  Params,
  escapeLike,
  type Plan,
  type PlanContext,
  type PlanTarget,
  type TextMode,
} from './pg/sql.js';
export { evaluateMessage, testMessage } from './pg/message-match.js';

export {
  SnapshotSync,
  type ResyncReason,
  type SyncPhase,
  type SyncStatus,
  type SnapshotSyncOptions,
} from './sync/snapshot-sync.js';
export type { SnapshotTransport } from './sync/contract.js';

export { SearchService } from './merge.js';
