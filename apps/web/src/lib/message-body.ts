import { MESSAGE_TEXT_FIELDS, type MessageBody } from '@lattice/sdk';

/**
 * Between what a person types and what the API stores.
 *
 * A message body is a **block array, never rendered markdown** — that is the contract, and it is
 * why this file exists instead of the composer shipping a string. The composer produces one text
 * block; the vocabulary is deliberately not richer than that, because a block type nothing
 * renders is a block type nobody should be able to write.
 *
 * The one rule with teeth: **the text has to live under a key in `MESSAGE_TEXT_FIELDS`**, which
 * is the registry `jsonb_block_text()` collects. A block that carries its text anywhere else
 * produces a message that is unfindable and whose `#path` mentions are never extracted — and the
 * failure is completely silent. `text` is on that list; the assertion below is here so that a
 * future block shape cannot quietly stop being one.
 */

const TEXT_FIELD = 'text';

if (!(MESSAGE_TEXT_FIELDS as readonly string[]).includes(TEXT_FIELD)) {
  throw new Error(
    `the composer writes its text under "${TEXT_FIELD}", which is no longer a registered ` +
      `text-bearing field (${MESSAGE_TEXT_FIELDS.join(', ')}); messages written this way would ` +
      'be unsearchable and their #path mentions would never resolve',
  );
}

/**
 * One text block.
 *
 * The shape mirrors what `PgMessageProvider` has been tested against since M1 —
 * `[{ type: 'text', spans: [{ text }] }]` — so a message this client writes and a message a
 * fixture inserted are the same kind of object.
 */
export function textBody(text: string): MessageBody {
  return [{ type: 'text', spans: [{ text }] }];
}

/**
 * Flatten a stored body back to the text a person typed.
 *
 * The JS twin of `collectBlockText()` in `packages/core/src/messages.ts`, which is itself the
 * twin of `jsonb_block_text()` in SQL. Three copies of one idea is two too many, and the reason
 * this one exists anyway is that the flattening has to happen in a browser with no database and
 * no server round trip. It walks every object at any depth and takes the registered keys, so a
 * body written by something other than this composer still renders rather than disappearing.
 */
export function bodyText(body: MessageBody): string {
  const parts: string[] = [];
  collect(body as unknown, parts);
  return parts.join(' ');
}

function collect(value: unknown, out: string[]): void {
  if (typeof value === 'string') return;
  if (Array.isArray(value)) {
    for (const item of value) collect(item, out);
    return;
  }
  if (value === null || typeof value !== 'object') return;

  const record = value as Record<string, unknown>;
  for (const field of MESSAGE_TEXT_FIELDS) {
    const found = record[field];
    if (typeof found === 'string' && found !== '') out.push(found);
  }
  for (const [key, child] of Object.entries(record)) {
    if ((MESSAGE_TEXT_FIELDS as readonly string[]).includes(key)) continue;
    collect(child, out);
  }
}
