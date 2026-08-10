import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { Node } from '@lattice/schema';
import { queryKeys } from '../../api/keys.js';
import { useFacets, useFacetVocabulary } from '../../api/queries.js';
import { describeError } from '../../lib/errors.js';
import { newIdempotencyKey } from '../../lib/idempotency.js';
import { useLattice } from '../../state/lattice.js';
import { useToasts } from '../toast.js';
import { SectionTitle } from './NodePage.js';

/**
 * Facets authored on this node.
 *
 * Authored, not resolved. Inheritance is M2: `node.facets_resolved` is `{}` for every node right
 * now, which is why this panel reads `GET /nodes/:ref/facets` — the rows somebody actually set —
 * and says out loud that inherited values are not shown yet. A panel that silently displayed an
 * empty resolved map would look like "this node has no facets", which is a different claim.
 *
 * These authored rows are also exactly what the search index carries, so what this panel shows is
 * what `facet:` finds. It is only the inherited half that is missing from both.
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

  return (
    <section data-testid="facet-panel">
      <SectionTitle>Facets</SectionTitle>

      {(facets.data ?? []).length === 0 && !facets.isLoading && (
        <p className="text-[12px] text-ink-faint">None set on this node.</p>
      )}

      <ul className="flex flex-wrap gap-1.5">
        {(facets.data ?? []).map((facet) => (
          <li
            key={`${facet.key}=${facet.value}`}
            data-testid="facet-chip"
            className={`flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] ${
              facet.negated
                ? 'bg-surface-2 text-ink-faint line-through'
                : 'bg-surface-3 text-ink-dim'
            }`}
            title={facet.negated ? 'negated: this subtree does not carry the inherited value' : ''}
          >
            <span className="font-mono">
              {facet.key}:{facet.value}
            </span>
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
        Authored values only — these are what `facet:` search matches. Values inherited from an
        ancestor are neither shown here nor searchable; inheritance arrives in M2.
      </p>
    </section>
  );
}
