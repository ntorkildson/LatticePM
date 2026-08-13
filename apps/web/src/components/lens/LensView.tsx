import { useVirtualizer } from '@tanstack/react-virtual';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  formatLensGroupBy,
  LENS_GROUP_BY_MAX_DEPTH,
  LENS_GROUP_NONE,
  LENS_GROUP_NONE_LABEL,
  type Lens,
  type LensEdgeRef,
  type LensEvaluation,
  type LensGroup,
  type LensRow,
  type Node,
  type UpdateLensInput,
} from '@lattice/schema';
import { parseQuery } from '@lattice/search';
import { useFacetVocabulary, useLens, useLensEvaluation } from '../../api/queries.js';
import { useUpdateLens } from '../../api/mutations.js';
import { describeError } from '../../lib/errors.js';
import { describeEvaluatedUnsupported, wantsArchived } from '../../lib/query-help.js';
import { nodeHref, useNavigate } from '../../lib/router.js';
import { useLattice } from '../../state/lattice.js';
import { ParseErrors, QueryUnderlay } from '../search/QueryField.js';
import { StateDot, useWorkflowIndex, type WorkflowIndex } from '../state.js';
import { useToasts } from '../toast.js';
import { LensRollup } from './LensRollup.js';

/**
 * A lens, seen.
 *
 * This is the view the whole mechanism was for. Everything UI-related in a studio lives in five
 * different branches — `Design.Inventory.UI`, `Art.HUD`, `Engineering.Frontend` — because the
 * tree is one hierarchy and a concern like "UI" is not. Facet inheritance made the connection
 * true in the data and the lens made it a saved question with a home; this page is where a person
 * finally sees the answer, and every choice below is judged on whether that feels good.
 *
 * ONE REQUEST. `GET /lenses/:ref/evaluate` returns the rows, the rollup over the entire match
 * set, the per-group rollups, and each row's typed edges. There is no per-row fetch anywhere in
 * this file and there must never be one: a lens is a list of things from all over the tree, and a
 * request per row is what turns "all UI work" into a loading screen.
 *
 * THE NUMBER FIRST, THE LIST SECOND. A cross-cutting view is opened to find out how much and
 * how stuck, so the rollup is above the results at full size and `blocked` is the one count drawn
 * in colour. Only `state_category` is ever branched on — a lens spans workflows by construction,
 * so `approved`, `shipped` and `landed` are three studios' words for `done` and the five
 * categories are the only vocabulary they share.
 *
 * THE PATH IS PART OF EVERY ROW. Not decoration: the entire value of a lens is seeing that the
 * same concern lives in five branches, and a list of bare titles would hide precisely that.
 *
 * EDITING IS COMMITTED, NOT CONTINUOUS. The query field parses on every keystroke — same
 * underlay, same diagnostics, same words as ⌘K, because there is one query language and it should
 * explain itself identically wherever it is typed — and shows an instant match count from the
 * in-browser corpus while the draft differs from what is saved. But it does not PATCH per
 * keystroke: a lens is a node, its edits are events, and a channel full of `lens.updated` from
 * somebody typing would be worse than useless. Enter saves; the server's answer replaces the
 * preview.
 *
 * WHAT IS NOT HERE. No graph, no board, no swimlanes. A lens is a query with a conversation, and
 * the conversation is one tab away on the same node.
 */

/** One result row, fixed height so the virtualiser needs no measurement pass. */
const ROW_HEIGHT = 30;
/** A group heading carries its own rollup, so it is taller — still fixed, still per-type. */
const GROUP_HEIGHT = 46;
const OVERSCAN = 12;

export function LensView({ node }: { node: Node }): React.JSX.Element {
  const lens = useLens(node.id);
  const [includeArchived, setIncludeArchived] = useState(false);
  const evaluation = useLensEvaluation(node.id, { includeArchived });

  if (lens.isError) {
    return (
      <div className="p-6 text-danger" role="alert">
        {describeError(lens.error)}
      </div>
    );
  }
  if (lens.data === undefined) return <div className="p-6 text-ink-dim">Loading the lens…</div>;

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="lens-view">
      <LensEditor
        lens={lens.data}
        includeArchived={includeArchived}
        onToggleArchived={() => setIncludeArchived((current) => !current)}
      />
      <LensAnswer evaluation={evaluation.data} loading={evaluation.isPending} />
      {evaluation.isError && (
        <div className="px-6 py-4 text-danger" role="alert">
          {describeError(evaluation.error)}
        </div>
      )}
    </div>
  );
}

/**
 * The query, the grouping, and the pin.
 *
 * Exactly the three fields `PATCH /lenses/:ref` owns, and nothing else. The title, the objective
 * and the state of a lens node are edited in the header above this by the same controls every
 * other node uses, and moving or renaming it is a node move with an alias — duplicating any of
 * that here would be a second set of rules that has to be kept in step with the first.
 */
function LensEditor({
  lens,
  includeArchived,
  onToggleArchived,
}: {
  lens: Lens;
  includeArchived: boolean;
  onToggleArchived: () => void;
}): React.JSX.Element {
  const { searchIndex, corpusVersion } = useLattice();
  const update = useUpdateLens();
  const toasts = useToasts();
  const vocabulary = useFacetVocabulary();

  const [draft, setDraft] = useState(lens.query);
  // The saved query wins whenever it changes underneath — somebody else's edit arriving over the
  // socket, or this tab's own save landing. Keyed on the value rather than reset on every render
  // so a half-typed draft survives the refetches that follow an unrelated event.
  useEffect(() => {
    setDraft(lens.query);
  }, [lens.query]);

  const parsed = useMemo(() => parseQuery(draft), [draft]);
  const dirty = draft.trim() !== lens.query;

  /**
   * The instant half of "live results".
   *
   * The authoritative answer is the server's, because only it can count a set larger than the
   * page and only it knows about `lens:` references. But the whole node corpus is already in this
   * browser, so an approximate count of what the draft would match costs a synchronous scan and
   * no round trip — which is what makes editing a query feel like the search box rather than like
   * a form. It is labelled as a preview and it disappears the moment the draft is saved.
   */
  const preview = useMemo(() => {
    if (!dirty || draft.trim() === '') return null;
    const { results, unsupported } = searchIndex.querySync(parsed.query, {
      limit: 500,
      includeArchived: wantsArchived(parsed.query),
    });
    return { count: results.length, approximate: unsupported.length > 0 };
    // `corpusVersion` is the dependency that matters: the index is mutable, so nothing about
    // `searchIndex` changes identity when a delta lands.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchIndex, parsed.query, dirty, draft, corpusVersion]);

  /**
   * All three edits go through one call, because all three are the same PATCH.
   *
   * A rejected edit has to say so out loud: the optimistic write in `useUpdateLens` has already
   * rolled the field back by the time this runs, so without the toast the control would silently
   * snap to its old value and read as a UI bug rather than as a refusal.
   */
  const patch = (input: UpdateLensInput): void => {
    update.mutate(
      { ref: lens.node.id, input },
      { onError: (error) => toasts.push({ tone: 'error', message: describeError(error) }) },
    );
  };

  const save = (): void => {
    const next = draft.trim();
    if (next === '' || next === lens.query) return;
    patch({ query: next });
  };

  return (
    <section className="shrink-0 border-b border-line" data-testid="lens-editor">
      <div className="relative">
        <QueryUnderlay
          source={draft}
          errors={parsed.errors}
          padding="px-6 py-2"
          size="text-[13px]"
        />
        <input
          data-testid="lens-query-input"
          aria-label="Lens query"
          autoComplete="off"
          spellCheck={false}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              save();
            }
            if (event.key === 'Escape') {
              event.preventDefault();
              setDraft(lens.query);
            }
          }}
          onBlur={save}
          className="relative w-full bg-transparent px-6 py-2 font-mono text-[13px] text-ink caret-accent outline-none"
        />
      </div>

      <ParseErrors errors={parsed.errors} />

      <div className="flex flex-wrap items-center gap-4 px-6 py-1.5 text-[11px] text-ink-faint">
        {dirty ? (
          <span data-testid="lens-draft-state" className="text-accent">
            unsaved — ↵ to save, esc to revert
            {preview !== null &&
              ` · ${preview.count}${preview.approximate ? '+' : ''} in this browser`}
          </span>
        ) : (
          <span data-testid="lens-draft-state">saved</span>
        )}

        <GroupByPicker
          value={lens.groupBy === null ? '' : formatLensGroupBy(lens.groupBy)}
          facetKeys={(vocabulary.data ?? []).map((entry) => entry.key)}
          onChange={(expression) => patch({ groupBy: expression === '' ? null : expression })}
        />

        <label className="flex items-center gap-1.5">
          <input
            type="checkbox"
            data-testid="lens-pinned"
            checked={lens.pinned}
            onChange={() => patch({ pinned: !lens.pinned })}
          />
          pinned
        </label>

        <label className="flex items-center gap-1.5">
          <input
            type="checkbox"
            data-testid="lens-include-archived"
            checked={includeArchived}
            onChange={onToggleArchived}
          />
          archived
        </label>
      </div>
    </section>
  );
}

/**
 * The grouping control, built from the grammar rather than from a list of strings.
 *
 * Every option's value is produced by `formatLensGroupBy`, and the path depths stop at
 * `LENS_GROUP_BY_MAX_DEPTH` — both from `@lattice/schema`, which is where the expression grammar
 * is defined and validated. Writing `` `facet:${key}` `` here instead would be the second copy of
 * a grammar the schema's own header warns about, and the one that gets `path:0` wrong. The facet
 * keys are the registry's, so the options are the vocabulary the studio actually defined.
 */
function GroupByPicker({
  value,
  facetKeys,
  onChange,
}: {
  value: string;
  facetKeys: readonly string[];
  onChange: (expression: string) => void;
}): React.JSX.Element {
  const depths = Array.from({ length: LENS_GROUP_BY_MAX_DEPTH }, (_, index) => index + 1);
  return (
    <label className="flex items-center gap-1.5">
      <span>group by</span>
      <select
        data-testid="lens-group-by"
        aria-label="Group by"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="rounded border border-line bg-surface-2 px-1 py-0.5 text-[11px] text-ink-dim"
      >
        <option value="">nothing</option>
        <option value={formatLensGroupBy({ kind: 'state' })}>state</option>
        {facetKeys.length > 0 && (
          <optgroup label="facet">
            {facetKeys.map((key) => (
              <option key={key} value={formatLensGroupBy({ kind: 'facet', key })}>
                facet: {key}
              </option>
            ))}
          </optgroup>
        )}
        <optgroup label="path">
          {depths.map((depth) => (
            <option key={depth} value={formatLensGroupBy({ kind: 'path', depth })}>
              path: first {depth} {depth === 1 ? 'segment' : 'segments'}
            </option>
          ))}
        </optgroup>
      </select>
    </label>
  );
}

/**
 * Everything below the editor: what was actually run, the rollup, the caveats, and the rows.
 *
 * `query` is rendered because it is not the query as typed — `lens:` references have been
 * expanded and the implicit `-kind:lens` added — and a lens whose results surprise somebody is
 * debugged by reading that one line.
 */
function LensAnswer({
  evaluation,
  loading,
}: {
  evaluation: LensEvaluation | undefined;
  loading: boolean;
}): React.JSX.Element {
  const workflows = useWorkflowIndex();

  if (evaluation === undefined) {
    return (
      <div className="p-6 text-ink-dim" data-testid="lens-results-loading">
        {loading ? 'Running…' : 'No results yet.'}
      </div>
    );
  }

  const caveats = describeEvaluatedUnsupported(evaluation.unsupported);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 border-b border-line px-6 py-3">
        <LensRollup rollup={evaluation.rollup} />
        <p
          className="mt-1.5 truncate font-mono text-[11px] text-ink-faint"
          title={evaluation.query}
        >
          ran: {evaluation.query}
        </p>
      </div>

      {caveats.length > 0 && (
        <ul
          className="shrink-0 border-b border-line bg-surface-2 px-6 py-2 text-[12px] text-danger"
          role="alert"
        >
          {caveats.map((note, index) => (
            <li key={index} data-testid="lens-unsupported">
              {note}
            </li>
          ))}
        </ul>
      )}

      {evaluation.groups !== null && (
        <p className="shrink-0 border-b border-line px-6 py-1 text-[11px] text-ink-faint">
          Grouped biggest first. A node can carry several values of one facet, so it appears under
          each — group totals can add up to more than {evaluation.rollup.total}.
        </p>
      )}

      <LensRows evaluation={evaluation} workflows={workflows} />

      {evaluation.hasMore && (
        <p className="shrink-0 border-t border-line px-6 py-2 text-[11px] text-ink-faint">
          Showing the {evaluation.rows.length} most recently touched. The counts above are over all{' '}
          {evaluation.rollup.total}.
        </p>
      )}
    </div>
  );
}

/**
 * The list, flat or grouped, virtualised either way.
 *
 * Headings and rows go into ONE array and one virtualiser, with a height per item *type* rather
 * than a measurement per item — the same trade `TreeView` makes and for the same reason: measuring
 * every row is what makes a long list stutter, and both shapes here are one line by design.
 *
 * A row is placed under every group it belongs to, because `row.groups` is a list. That is not a
 * bug and it is not deduplicated: a task tagged `discipline:art` and `discipline:eng` genuinely
 * is both, and hiding it from one heading would make a group's own rollup disagree with the rows
 * beneath it. The banner above says so in words.
 *
 * A group with no rows on this page still gets its heading and its rollup. The rollup is over the
 * whole match set and the rows are one page ordered globally, so a small group can legitimately
 * have all of its members further down; a heading that vanished would read as "zero".
 */
type Item =
  | { type: 'group'; key: string; group: LensGroup; count: number }
  | { type: 'row'; key: string; row: LensRow };

function LensRows({
  evaluation,
  workflows,
}: {
  evaluation: LensEvaluation;
  workflows: WorkflowIndex;
}): React.JSX.Element {
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const items = useMemo<Item[]>(() => {
    if (evaluation.groups === null) {
      return evaluation.rows.map((row) => ({ type: 'row', key: row.node.id, row }));
    }
    const out: Item[] = [];
    for (const group of evaluation.groups) {
      const members = evaluation.rows.filter((row) => row.groups.includes(group.key));
      out.push({ type: 'group', key: `g:${group.key}`, group, count: members.length });
      for (const row of members) {
        out.push({ type: 'row', key: `${group.key}:${row.node.id}`, row });
      }
    }
    return out;
  }, [evaluation.rows, evaluation.groups]);

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => (items[index]?.type === 'group' ? GROUP_HEIGHT : ROW_HEIGHT),
    overscan: OVERSCAN,
  });

  if (items.length === 0) {
    return (
      <div className="flex-1 px-6 py-10 text-center text-ink-dim" data-testid="lens-empty">
        Nothing matches this query. That is an answer — the query above ran over the whole tree.
      </div>
    );
  }

  return (
    <div
      ref={scrollRef}
      role="list"
      aria-label="Lens results"
      data-testid="lens-results"
      className="min-h-0 flex-1 overflow-auto"
    >
      <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
        {virtualizer.getVirtualItems().map((virtual) => {
          const item = items[virtual.index]!;
          return (
            <div
              key={item.key}
              className="absolute left-0 top-0 w-full"
              style={{ height: virtual.size, transform: `translateY(${virtual.start}px)` }}
            >
              {item.type === 'group' ? (
                <GroupHeading group={item.group} shown={item.count} />
              ) : (
                <LensRowView row={item.row} workflows={workflows} />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function GroupHeading({ group, shown }: { group: LensGroup; shown: number }): React.JSX.Element {
  const label = group.key === LENS_GROUP_NONE ? LENS_GROUP_NONE_LABEL : group.label;
  return (
    <div
      className="flex h-full items-center gap-3 border-b border-line bg-surface-2 px-6"
      data-testid="lens-group"
      data-group={group.key}
    >
      <span
        className={`truncate font-medium ${
          group.key === LENS_GROUP_NONE ? 'text-ink-faint italic' : 'text-ink'
        }`}
      >
        {label}
      </span>
      <LensRollup rollup={group.rollup} size="sm" testId="lens-group-rollup" />
      {shown === 0 && <span className="ml-auto text-[11px] text-ink-faint">none on this page</span>}
    </div>
  );
}

/**
 * One matching node.
 *
 * A link, not a button: a lens result is an address, and middle-click, ⌘-click and copy-link all
 * have to work or the view is a dead end that happens to be pretty. `nodeHref` on the id rather
 * than the path, so a rename somewhere else in the tree does not break the row under the cursor.
 */
function LensRowView({
  row,
  workflows,
}: {
  row: LensRow;
  workflows: WorkflowIndex;
}): React.JSX.Element {
  const navigate = useNavigate();
  const node = row.node;
  const state = workflows.stateOf(node);

  return (
    <a
      href={nodeHref(node.id)}
      role="listitem"
      data-testid="lens-row"
      data-path={node.path}
      data-category={node.stateCategory}
      onClick={(event) => {
        // Left click with no modifier navigates in place; everything else is the browser's.
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
        event.preventDefault();
        navigate(nodeHref(node.id));
      }}
      className="flex h-full items-center gap-3 border-b border-line px-6 text-[12px] hover:bg-surface-2"
    >
      <StateDot node={node} index={workflows} />
      <span className="shrink-0 truncate font-medium text-ink">{node.title}</span>
      {/*
        The path, and it is the point. A lens exists to show that the same concern lives in five
        branches, so the branch each row came from is data rather than decoration.
      */}
      <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-faint">
        {node.path}
      </span>
      <EdgeChips edges={row.edges} />
      {row.assignee !== null && (
        <span className="shrink-0 text-[11px] text-ink-faint">@{row.assignee}</span>
      )}
      <span className="shrink-0 text-[11px] text-ink-dim">{state?.label ?? node.state}</span>
    </a>
  );
}

/** Kind and direction, per typed edge, folded to one chip per pair. Never a graph. */
const EDGE_CHIP_LIMIT = 3;

function EdgeChips({ edges }: { edges: readonly LensEdgeRef[] }): React.JSX.Element | null {
  if (edges.length === 0) return null;

  const grouped = new Map<string, LensEdgeRef[]>();
  for (const edge of edges) {
    const key = `${edge.direction}:${edge.kind}`;
    const bucket = grouped.get(key);
    if (bucket === undefined) grouped.set(key, [edge]);
    else bucket.push(edge);
  }

  const chips = [...grouped.entries()];
  return (
    <span className="flex shrink-0 items-center gap-1" data-testid="lens-row-edges">
      {chips.slice(0, EDGE_CHIP_LIMIT).map(([key, group]) => {
        const first = group[0]!;
        return (
          <span
            key={key}
            data-testid="lens-edge-chip"
            data-kind={first.kind}
            data-direction={first.direction}
            className="rounded bg-surface-3 px-1 text-[10px] text-ink-dim"
            // Direction is from this row's point of view, which is the only reading that makes
            // `implements` and `derived-from` mean anything to somebody looking at one end.
            title={group
              .map(
                (edge) =>
                  `${edge.direction === 'out' ? 'this →' : '← this'} ${edge.kind}: ${edge.title} (${edge.path}, ${edge.stateCategory})`,
              )
              .join('\n')}
          >
            {first.direction === 'out' ? '→' : '←'} {first.kind}
            {group.length > 1 && ` ×${group.length}`}
          </span>
        );
      })}
      {chips.length > EDGE_CHIP_LIMIT && (
        <span className="text-[10px] text-ink-faint">+{chips.length - EDGE_CHIP_LIMIT}</span>
      )}
    </span>
  );
}
