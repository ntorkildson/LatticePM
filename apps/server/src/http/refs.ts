import { nodeRefSchema, pathSchema, uuidSchema, type NodeRef } from '@lattice/schema';
import { ValidationError } from '@lattice/core';

/**
 * One URL segment, two addressing schemes (§7.3).
 *
 * `/nodes/9f3c…` and `/nodes/Game.Inventory.UI` both work, and which one a caller used is
 * decided by whether the segment parses as a UUID. That is unambiguous rather than merely
 * convenient: a UUID contains hyphens and no dots, a path segment may not begin with a hyphen
 * and a path is dot-separated, so no string is both.
 *
 * Paths are what humans and agents type and are mutable; UUIDs are what edges and stored
 * references use and are not. Giving both the same route means an agent holding either one never
 * has to ask which endpoint to call.
 */
export function nodeRefFromParam(raw: string): NodeRef {
  const value = decodeURIComponent(raw).trim();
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
