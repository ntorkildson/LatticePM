# @lattice/schema

Zod schemas shared by the domain service, the HTTP adapter, the SDK, and the web client
(design doc §7.2). These are the single source of truth for shapes; the OpenAPI document and
the typed client are generated from them rather than hand-maintained.

What lives here:

- `primitives.ts` — slugs, paths, UUIDs, and the **fixed** `StateCategory` set.
- `node.ts` — node records and the inputs for every `packages/core` node operation.
- `workflow.ts` — user-defined workflows: an ordered state list plus optional transitions.
- `facet.ts`, `edge.ts`, `event.ts` — the remaining M1 vocabularies.
- `search.ts` — the node snapshot and delta wire shapes the client search index syncs from
  (design doc §6.3). Here rather than in `@lattice/search` because the server that produces
  them and the browser that consumes them must agree without importing each other.

What does **not** live here: HTTP request/response envelopes, pagination cursors, or auth
payloads. Those belong to the HTTP workstream and should be composed from these types.
