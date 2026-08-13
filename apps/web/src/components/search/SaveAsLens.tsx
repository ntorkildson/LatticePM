import { useMemo, useState } from 'react';
import type { Lens } from '@lattice/schema';
import { parseQuery, type LocalNodeProvider } from '@lattice/search';
import { useCreateLens } from '../../api/mutations.js';
import { describeError } from '../../lib/errors.js';
import { useLattice } from '../../state/lattice.js';

/**
 * Turning the query you just typed into a lens.
 *
 * The whole reason this lives in the palette rather than behind a "New lens" button somewhere is
 * that the interesting moment is the one right after a filter turns out to be worth keeping. A
 * cross-cutting concern — all UI work, everything blocked in art — is discovered by typing, and
 * if saving it costs a trip to another screen it gets re-typed every morning instead, which is
 * exactly the failure lenses exist to prevent.
 *
 * TWO THINGS ARE PREFILLED AND BOTH ARE EDITABLE.
 *
 * The **title** is the query itself, capped. A lens named `is:blocked facet:discipline=art` is a
 * worse name than "Blocked art" and a much better one than "Untitled lens": it says what the
 * thing asks, and the person saving it is the one who knows the short name, so the field is
 * focused and selected and one word replaces it.
 *
 * The **parent** is guessed from where the lenses already are, read out of the in-browser index
 * with no request: the parent path shared by the most existing lenses. A studio that keeps its
 * lenses under `Lens` gets `Lens` without ever configuring anything, and a studio with none yet
 * gets a blank field, which creates a root. Guessing from the corpus rather than from a setting
 * means the guess improves as the tree does.
 */

/** Long enough to be a name, short enough not to be a paragraph. */
const TITLE_LIMIT = 60;

export function SaveAsLens({
  query,
  onCancel,
  onSaved,
}: {
  query: string;
  onCancel: () => void;
  onSaved: (lens: Lens) => void;
}): React.JSX.Element {
  const { searchIndex } = useLattice();
  const create = useCreateLens();

  const suggestedParent = useMemo(() => commonLensParent(searchIndex), [searchIndex]);
  const [title, setTitle] = useState(() => query.slice(0, TITLE_LIMIT));
  const [parent, setParent] = useState(suggestedParent);
  const [error, setError] = useState<string | null>(null);

  const submit = (): void => {
    const trimmedTitle = title.trim();
    const trimmedParent = parent.trim();
    if (trimmedTitle === '') return;
    setError(null);
    create.mutate(
      {
        input: {
          title: trimmedTitle,
          query,
          pinned: true,
          ...(trimmedParent === '' ? {} : { parent: { path: trimmedParent } }),
        },
      },
      {
        onSuccess: (result) => onSaved(result.lens),
        onError: (cause: unknown) => setError(describeError(cause)),
      },
    );
  };

  return (
    <form
      data-testid="save-lens-form"
      className="border-b border-line bg-surface-2 px-4 py-3 text-[12px]"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <p className="mb-2 text-ink-faint">
        Save as a lens — a node with a path and a conversation, whose results are this query,
        recomputed every time somebody opens it.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="shrink-0 text-ink-faint">name</span>
          <input
            data-testid="lens-title-input"
            aria-label="Lens name"
            autoFocus
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            onFocus={(event) => event.currentTarget.select()}
            className="min-w-0 flex-1 rounded border border-line bg-surface px-1.5 py-1 outline-none focus:border-accent"
          />
        </label>
        <label className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="shrink-0 text-ink-faint">under</span>
          <input
            data-testid="lens-parent-input"
            aria-label="Parent path"
            placeholder="blank makes it a root"
            value={parent}
            onChange={(event) => setParent(event.target.value)}
            className="min-w-0 flex-1 rounded border border-line bg-surface px-1.5 py-1 font-mono outline-none focus:border-accent"
          />
        </label>
        <button
          type="submit"
          data-testid="lens-save-submit"
          disabled={create.isPending || title.trim() === ''}
          className="rounded border border-line bg-surface-3 px-2 py-1 hover:bg-surface disabled:opacity-40"
        >
          {create.isPending ? 'saving…' : 'Save'}
        </button>
        <button type="button" className="text-ink-faint hover:text-ink" onClick={onCancel}>
          cancel
        </button>
      </div>
      <p className="mt-2 font-mono text-[11px] text-ink-faint">{query}</p>
      {error !== null && (
        <p className="mt-1 text-danger" role="alert" data-testid="lens-save-error">
          {error}
        </p>
      )}
    </form>
  );
}

/**
 * Where the lenses live, according to the tree itself.
 *
 * `kind:lens` against the in-browser corpus is synchronous and costs nothing, so this is a guess
 * made from data rather than a constant somebody has to keep true. The mode of the existing
 * lenses' parent paths wins; ties go to whichever the scan met first, which is stable enough for
 * a prefilled field the user can overwrite.
 *
 * An empty answer is the right answer for a tree with no lenses in it: the field stays blank and
 * the lens is created as a root, which is where the first one has to go anyway.
 */
function commonLensParent(index: LocalNodeProvider): string {
  const { results } = index.querySync(parseQuery('kind:lens').query, { limit: 200 });
  const counts = new Map<string, number>();
  for (const result of results) {
    const segments = result.path.split('.');
    if (segments.length < 2) continue;
    const parent = segments.slice(0, -1).join('.');
    counts.set(parent, (counts.get(parent) ?? 0) + 1);
  }
  let best = '';
  let bestCount = 0;
  for (const [path, count] of counts) {
    if (count > bestCount) {
      best = path;
      bestCount = count;
    }
  }
  return best;
}
