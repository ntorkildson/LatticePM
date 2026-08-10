# @lattice/sdk

**Not built yet.** Milestone 1, workstream 3.

Will hold the typed HTTP client used by the web app, the CLI, and integrations, generated from the
same Zod schemas in `@lattice/schema` that the server validates with. There is no hand-maintained
schema file to drift.

The CLI talks to the HTTP API through this rather than to `@lattice/core` directly, so it exercises
the same surface a third party would.
