/**
 * `@lattice/vcs` — the version-control provider seam (design doc §11).
 *
 * This package defines *how* Lattice talks to a version control system and implements the pure,
 * I/O-free parts of turning a change into node attachments. It deliberately contains **no
 * network clients**: Git, Lore, Perforce, and Diversion ship as honest stubs whose job is to
 * prove the interface fits four genuinely different systems, and `MemoryVcsProvider` is the one
 * complete implementation, for tests and for UI development.
 *
 * See `README.md` for how to implement a real provider and for the per-backend research.
 */

export * from './errors.js';
export * from './provider.js';
export * from './glob.js';
export * from './references.js';
export * from './path-rules.js';
export * from './linkage.js';
export * from './providers/index.js';
