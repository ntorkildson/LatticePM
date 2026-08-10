import { nodeRefSchema, pathSchema, uuidSchema, type NodeRef } from '@lattice/schema';
import { ValidationError } from '@lattice/core';

/**
 * One argument, two addressing schemes (§7.3).
 *
 * Every tool takes `node: "Game.Inventory.UI"` or `node: "9f3c…"` and never asks which. A UUID
 * contains hyphens and no dots; a path is dot-separated and its segments may not begin with a
 * hyphen; no string is both. Same rule as `apps/server/src/http/refs.ts`, so an agent that reads
 * a UUID out of one surface can paste it into the other.
 *
 * Stale paths resolve through `path_alias` inside `packages/core`, which is why an agent holding
 * a path from a six-month-old standing instruction lands on the right node instead of a 404.
 */
export function toNodeRef(raw: string): NodeRef {
  const value = raw.trim();
  if (value === '') throw new ValidationError('a node reference is required', {});

  if (uuidSchema.safeParse(value).success) return { id: value };

  const path = pathSchema.safeParse(value);
  if (!path.success) {
    throw new ValidationError(
      `'${value}' is neither a UUID nor a valid dot path (segments may contain letters, digits, underscores, and hyphens, and may not start with a hyphen)`,
      { value },
    );
  }
  return nodeRefSchema.parse({ path: path.data });
}
