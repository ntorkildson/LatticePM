import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { Node, ResolvedFacet } from '@lattice/schema';
import { queryKeys } from '../../api/keys.js';
import { useFacets, useFacetVocabulary } from '../../api/queries.js';
import { describeError } from '../../lib/errors.js';
import { newIdempotencyKey } from '../../lib/idempotency.js';
import { useLattice } from '../../state/lattice.js';
import { useToasts } from '../toast.js';
import { nodeHref } from '../../lib/router.js';
import { SectionTitle } from './NodePage.js';

const ORDER: Record<ResolvedFacet['origin'], number> = { authored: 0, inherited: 1, negated: 2 };

const CHIP: Record<ResolvedFacet['origin'], string> = {
  authored: 'bg-surface-3 text-ink-dim',
  // Dimmer and outlined rather than filled: an inherited value is true of this node but was not
  // decided here, and the chip should read that way at a glance.
  inherited: 'border border-line bg-transparent text-ink-faint',
  negated: 'bg-surface-2 text-ink-faint line-through',
};

function CHIP_TITLE(facet: ResolvedFacet): string {
  switch (facet.origin) {
    case 'authored':
      return 'set on this node';
    case 'inherited':
      return facet.source === null
        ? 'inherited from an ancestor'
        : `inherited from ${facet.source.title} (${facet.source.path})`;
    case 'negated':
      return 'negated: this node and everything beneath it do not carry this value';
  }
}

/**
 * Every facet that applies to this node, and where each one came from.
 *
 * The panel used to show authored rows only and say so in a footnote, because inheritance did not
 * exist and a resolved map that was always `{}` would have looked like "this node has no facets".
 * Migration 0007 made the resolved set real, so this now shows all three populations — what this
 * node asserts, what it inherits, and what it refuses — which is exactly what `GET
 * /nodes/:ref/facets` returns, tagged with `origin`.
 *
 * **Inherited chips are not removable, and that is the load-bearing distinction here.** There is
 * no row on this node to delete; the value lives on an ancestor, so the chip links to that
 * ancestor instead. Offering an × that silently did nothing — or worse, deleted the ancestor's
 * tag for the entire subtree — is the mistake this split exists to prevent. The way to opt out of
 * an inherited value is to negate it, which is an authored row of its own and shows up as one.
 *
 * The resolved set is also what the search index carries, so what this panel shows is what
 * `facet:` finds, inheritance included. The two cannot disagree.
 *
 * Values come from the registry, because the point of a registry-controlled vocabulary is that an
 * agent or a person picks from a list instead of inventing `platform:Switch`,
 * `platform:switch`, and `platform:nintendo-switch` across three weeks.
 */
export function FacetPanel({ node }: { node: Node }): React.JSX.Element {
  const facets = useFacets(node.id);
  const vocabulary = useFacetVocabulary();
  const { client } = useLattice();
  const queryClient = useQueryClient();
  const toasts = useToasts();

  const [key, setKey] = useState('');
  const [value, setValue] = useState('');

  const refresh = (): void => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.facets(node.id) });
  };
  const fail = (error: unknown): void => {
    toasts.push({ tone: 'error', message: describeError(error) });
  };

  const entries = vocabulary.data ?? [];
  const selectedKey = key === '' ? (entries[0]?.key ?? '') : key;
  const values = entries.find((entry) => entry.key === selectedKey)?.values ?? [];

  // Authored first, then inherited, then the refusals. What this node says about itself leads;
  // what it was handed follows; what it has struck out sits at the end where it reads as an
  // exception rather than as a tag.
  const all = [...(facets.data ?? [])].sort(
    (a, b) =>
      ORDER[a.origin] - ORDER[b.origin] ||
      a.key.localeCompare(b.key) ||
      a.value.localeCompare(b.value),
  );

  return (
    <section data-testid="facet-panel">
      <SectionTitle>Facets</SectionTitle>

      {all.length === 0 && !facets.isLoading && (
        <p className="text-[12px] text-ink-faint">
          None — nothing set here, and nothing inherited from an ancestor.
        </p>
      )}

      <ul className="flex flex-wrap gap-1.5">
        {all.map((facet) => (
          <li
            key={`${facet.origin}:${facet.key}=${facet.value}`}
            data-testid="facet-chip"
            data-origin={facet.origin}
            className={`flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] ${CHIP[facet.origin]}`}
            title={CHIP_TITLE(facet)}
          >
            <span className="font-mono">
              {facet.key}:{facet.value}
            </span>
            {facet.origin === 'inherited' ? (
              // No row on this node to remove. The chip points at the ancestor that set it, so
              // the answer to "why does this say art?" is one click away.
              facet.source !== null && (
                <a
                  href={nodeHref(facet.source.id)}
                  className="text-ink-faint hover:text-accent"
                  title={`Inherited from ${facet.source.path}`}
                >
                  ↑
                </a>
              )
            ) : (
              <button
                type="button"
                aria-label={`Remove ${facet.key}:${facet.value}`}
                className="hover:text-danger"
                onClick={() => {
                  void client.facets
                    .remove(
                      node.id,
                      { key: facet.key, value: facet.value },
                      { idempotencyKey: newIdempotencyKey('facet-remove') },
                    )
                    .then(refresh)
                    .catch(fail);
                }}
              >
                ×
              </button>
            )}
          </li>
        ))}
      </ul>

      {entries.length === 0 ? (
        <p className="mt-2 text-[11px] text-ink-faint">
          No facet keys are registered. Nothing is seeded — define your own vocabulary in Registry.
        </p>
      ) : (
        <form
          className="mt-2 flex gap-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            const chosen = value === '' ? (values[0]?.value ?? '') : value;
            if (selectedKey === '' || chosen === '') return;
            void client.facets
              .set(
                node.id,
                { key: selectedKey, value: chosen },
                { idempotencyKey: newIdempotencyKey('facet-set') },
              )
              .then(() => {
                setValue('');
                refresh();
              })
              .catch(fail);
          }}
        >
          <select
            aria-label="Facet key"
            value={selectedKey}
            onChange={(event) => {
              setKey(event.target.value);
              setValue('');
            }}
            className="rounded border border-line bg-surface-2 px-1 py-0.5 text-[12px]"
          >
            {entries.map((entry) => (
              <option key={entry.key} value={entry.key}>
                {entry.key}
              </option>
            ))}
          </select>
          <select
            aria-label="Facet value"
            value={value === '' ? (values[0]?.value ?? '') : value}
            onChange={(event) => setValue(event.target.value)}
            className="min-w-0 flex-1 rounded border border-line bg-surface-2 px-1 py-0.5 text-[12px]"
          >
            {values.length === 0 && <option value="">no values registered</option>}
            {values.map((entry) => (
              <option key={entry.value} value={entry.value}>
                {entry.label ?? entry.value}
              </option>
            ))}
          </select>
          <button
            type="submit"
            className="rounded border border-line bg-surface-2 px-2 text-[12px] hover:bg-surface-3"
          >
            Set
          </button>
        </form>
      )}

      <p className="mt-2 text-[11px] text-ink-faint">
        These are exactly what `facet:` search matches. Inherited values apply to this node and
        everything beneath it — to opt one subtree out, set the same key and value here as a
        negation rather than trying to remove it.
      </p>
    </section>
  );
}
