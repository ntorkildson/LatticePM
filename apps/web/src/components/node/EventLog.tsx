import type { Event } from '@lattice/schema';

/**
 * The node's own log.
 *
 * Rendered generically on purpose. `event.kind` is text in the database precisely so plugins can
 * add kinds without a migration, so this formats the kinds it knows and falls back to the raw
 * kind plus its payload keys for anything else — an unknown event shows up as an unknown event,
 * rather than vanishing from the history.
 */
export function EventLog({
  events,
  loading,
}: {
  events: readonly Event[];
  loading: boolean;
}): React.JSX.Element {
  if (loading) return <p className="text-ink-faint">…</p>;
  if (events.length === 0) return <p className="text-[12px] text-ink-faint">Nothing yet.</p>;

  return (
    <ol className="flex flex-col gap-1" data-testid="event-log">
      {events.map((event) => (
        <li key={event.seq.toString()} className="flex items-baseline gap-2 text-[12px]">
          <time
            dateTime={event.at.toISOString()}
            title={event.at.toLocaleString()}
            className="shrink-0 tabular-nums text-ink-faint"
          >
            {relative(event.at)}
          </time>
          <span className="text-ink-dim">{describeEvent(event)}</span>
        </li>
      ))}
    </ol>
  );
}

export function describeEvent(event: Event): string {
  const payload = event.payload;
  switch (event.kind) {
    case 'node.created':
      return `created as ${String(payload.path ?? '')}`;
    case 'node.moved': {
      if (payload.reordered === true && payload.renamed !== true && payload.reparented !== true) {
        return 'reordered among its siblings';
      }
      const parts: string[] = [];
      if (payload.renamed === true) parts.push('renamed');
      if (payload.reparented === true) parts.push('moved');
      const rewritten = Number(payload.descendants_rewritten ?? 0);
      const suffix = rewritten > 0 ? ` (${rewritten} descendant paths rewritten)` : '';
      return `${parts.join(' and ') || 'moved'} ${String(payload.from_path ?? '')} → ${String(
        payload.to_path ?? '',
      )}${suffix}`;
    }
    case 'node.updated': {
      const fields = Array.isArray(payload.fields)
        ? (payload.fields as string[])
        : payload.field !== undefined
          ? [String(payload.field)]
          : [];
      return fields.length === 0 ? 'updated' : `updated ${fields.join(', ')}`;
    }
    case 'node.archived':
      return `archived (${String(payload.archived_count ?? 1)} nodes)`;
    case 'node.unarchived':
      return `restored (${String(payload.restored_count ?? 1)} nodes)`;
    case 'state.changed':
      return `state ${String(payload.from ?? '')} → ${String(payload.to ?? '')}`;
    case 'facet.set':
      return `facet ${String(payload.key ?? '')}:${String(payload.value ?? '')}${
        payload.negated === true ? ' (negated)' : ''
      }`;
    case 'facet.removed':
      return `facet removed ${String(payload.key ?? '')}:${String(payload.value ?? '')}`;
    case 'edge.created':
      return `${String(payload.kind ?? 'link')} edge created`;
    case 'edge.deleted':
      return `${String(payload.kind ?? 'link')} edge deleted`;
    default:
      return `${event.kind} (${Object.keys(payload).join(', ')})`;
  }
}

const UNITS: [number, Intl.RelativeTimeFormatUnit][] = [
  [60_000, 'second'],
  [3_600_000, 'minute'],
  [86_400_000, 'hour'],
  [604_800_000, 'day'],
];

function relative(at: Date): string {
  const delta = Date.now() - at.getTime();
  if (delta < 45_000) return 'just now';
  const formatter = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'narrow' });
  for (const [bound, unit] of UNITS) {
    if (delta < bound) {
      const divisor =
        unit === 'second'
          ? 1000
          : unit === 'minute'
            ? 60_000
            : unit === 'hour'
              ? 3_600_000
              : 86_400_000;
      return formatter.format(-Math.round(delta / divisor), unit);
    }
  }
  return at.toLocaleDateString();
}
