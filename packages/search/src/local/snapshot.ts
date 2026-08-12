import {
  nodeSnapshotSchema,
  type NodeDelta,
  type NodeSnapshot,
  type NodeSnapshotRow,
} from '@lattice/schema';
import type { NodeDoc } from '../types.js';

/**
 * Translation between the wire snapshot (`@lattice/schema`) and the provider's document shape.
 *
 * Both directions live here because both ends of the sync need them and neither should own the
 * other: the HTTP adapter encodes, the browser decodes, and the encoder is also what the tests
 * and the benchmark use to build a corpus, so a change to the wire format breaks all three at
 * once instead of silently in production.
 */

export function rowToDoc(row: NodeSnapshotRow): NodeDoc {
  return {
    kind: 'node',
    id: row.id,
    path: row.path,
    title: row.title,
    nodeKind: row.kind,
    state: row.state,
    stateCategory: row.stateCategory,
    facets: row.facets,
    assignee: row.assignee,
    pm: row.pm,
    author: row.author,
    objective: row.objective,
    updatedAt: row.updatedAt,
    archived: row.archived,
  };
}

export function docToRow(doc: NodeDoc): NodeSnapshotRow {
  return {
    id: doc.id,
    path: doc.path,
    title: doc.title,
    kind: doc.nodeKind,
    state: doc.state,
    stateCategory: doc.stateCategory,
    facets: doc.facets as Record<string, string[]>,
    assignee: doc.assignee,
    pm: doc.pm,
    author: doc.author,
    objective: doc.objective,
    updatedAt: doc.updatedAt,
    archived: doc.archived,
  };
}

export interface DecodeOptions {
  /**
   * Validate the payload with the Zod schema before decoding.
   *
   * On by default, because a malformed snapshot that half-loads is far worse to debug than one
   * that refuses. Turn it off only where the payload has already been validated at the transport
   * boundary — the benchmark does, so that it measures searching and not parsing.
   */
  readonly validate?: boolean;
}

export interface DecodedSnapshot {
  readonly version: bigint;
  readonly docs: readonly NodeDoc[];
}

export function decodeSnapshot(
  snapshot: NodeSnapshot,
  options: DecodeOptions = {},
): DecodedSnapshot {
  const payload = options.validate === false ? snapshot : nodeSnapshotSchema.parse(snapshot);
  const columns = payload.columns;
  const docs: NodeDoc[] = new Array(payload.count);
  for (let i = 0; i < payload.count; i += 1) {
    docs[i] = {
      kind: 'node',
      id: columns.id[i]!,
      path: columns.path[i]!,
      title: columns.title[i]!,
      nodeKind: columns.kind[i]!,
      state: columns.state[i]!,
      stateCategory: columns.stateCategory[i]!,
      facets: columns.facets[i]!,
      assignee: columns.assignee[i]!,
      pm: columns.pm[i]!,
      author: columns.author[i]!,
      objective: columns.objective[i]!,
      updatedAt: columns.updatedAt[i]!,
      archived: columns.archived[i]!,
    };
  }
  return { version: BigInt(payload.version), docs };
}

/** The inverse. The HTTP adapter's `GET /search/snapshot` handler is one call to this. */
export function encodeSnapshot(docs: readonly NodeDoc[], version: bigint): NodeSnapshot {
  const columns: NodeSnapshot['columns'] = {
    id: [],
    path: [],
    title: [],
    kind: [],
    state: [],
    stateCategory: [],
    facets: [],
    assignee: [],
    pm: [],
    author: [],
    objective: [],
    updatedAt: [],
    archived: [],
  };
  for (const doc of docs) {
    columns.id.push(doc.id);
    columns.path.push(doc.path);
    columns.title.push(doc.title);
    columns.kind.push(doc.nodeKind);
    columns.state.push(doc.state);
    columns.stateCategory.push(doc.stateCategory);
    columns.facets.push(doc.facets as Record<string, string[]>);
    columns.assignee.push(doc.assignee);
    columns.pm.push(doc.pm);
    columns.author.push(doc.author);
    columns.objective.push(doc.objective);
    columns.updatedAt.push(doc.updatedAt);
    columns.archived.push(doc.archived);
  }
  return { version: version.toString(), count: docs.length, columns };
}

export function decodeDelta(delta: NodeDelta): {
  seq: bigint;
  prevSeq: bigint;
  upserts: NodeDoc[];
  deletes: readonly string[];
} {
  return {
    seq: BigInt(delta.seq),
    prevSeq: BigInt(delta.prevSeq),
    upserts: delta.upserts.map(rowToDoc),
    deletes: delta.deletes,
  };
}
