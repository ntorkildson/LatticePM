# @lattice/search

**Not built yet.** Milestone 1, workstream 6.

Will hold the `SearchProvider` interface and the query AST, plus two implementations: the
client-side node corpus (real JavaScript `RegExp` over a synced snapshot, no server round trip)
and the Postgres message provider (`tsvector`, later `pg_trgm`).

The rule this package exists to enforce: nothing outside it issues raw SQL text queries and no
route handler builds a `to_tsquery` string. One parser produces the AST; every provider consumes
the same AST; a provider that cannot express a clause declares it rather than silently returning
wrong results.

Snapshot inputs already exist in `@lattice/core`: node path, title, state, state category, and
facets, versioned by `event.seq`.
