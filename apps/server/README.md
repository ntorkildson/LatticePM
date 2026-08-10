# @lattice/server

**Not built yet.** Milestone 1, workstreams 3, 4, and 7.

Fastify. HTTP adapters over `@lattice/core`, the WebSocket endpoint, auth (magic link for humans,
scoped tokens for agents), and the MCP server mounted in the same process.

An adapter's job is to parse a request into a service call, call it, and serialise the result. No
domain logic here, ever — if an MCP tool needs a rollup, that is a service method with a name, a
Zod input, and a test, and the REST API exposes it too.

Ready to build against:

- Every `@lattice/core` method returns plain data and throws errors with stable `code` values
  (`not_found`, `conflict`, `validation`, `forbidden`, `cycle`, `invalid_state`,
  `invalid_transition`) for status mapping.
- `ResolvedNode.viaAlias` is the `308 Permanent Redirect` signal described in design doc §7.3.
- `listEvents({ afterSeq })` is the reconnect replay path.
