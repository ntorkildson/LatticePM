import { customType } from 'drizzle-orm/pg-core';

/**
 * Postgres `ltree` as a Drizzle column type.
 *
 * Drizzle has no built-in ltree, and the alternative — declaring the column as text and casting
 * everywhere — loses the operators that make paths worth using (`<@`, `@>`, `nlevel`, `subpath`).
 * The wire representation is a plain dot-separated string in both directions, so the mapping is
 * an identity function with a name; the value of the type is that `::ltree` casts appear in one
 * file instead of in every query.
 */
export const ltree = customType<{ data: string; driverData: string }>({
  dataType() {
    return 'ltree';
  },
});
