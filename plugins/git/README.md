# @lattice/plugin-git

**Not built yet.** Post-M1, and deliberately so.

The plugin API is meant to be _extracted_ from the Git and Perforce integrations rather than
invented ahead of them — an extension API with zero consumers fits nothing. This directory exists
so the shape is reserved.

Planned: webhook ingest (GitHub/GitLab, or a `post-receive` hook for self-hosted), commit-message
node references resolved through `path_alias`, and repo path-glob mapping rules stored as
validated `ext` JSONB on a config node inside the tree.
