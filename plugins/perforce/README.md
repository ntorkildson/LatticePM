# @lattice/plugin-perforce

**Not built yet.** Post-M1, same reasoning as `plugins/git`.

Planned: a `change-commit` trigger posting changelists to the API, with a polling fallback
(`p4 changes -l -s submitted` from a stored high-water mark) for studios that cannot install
server triggers — which doubles as the backfill mechanism when the trigger was down.

Depot path-glob mapping matters more here than for Git: artists will not tag anything, ever, and a
design that depends on them doing so is a design that fails.
