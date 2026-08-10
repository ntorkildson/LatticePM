# Taxonomy: choosing your tree

**Lattice has no opinion about your roots.** It ships no tree, seeds no branches, and contains no
code or constraint that assumes a particular root exists or that the tree is a particular depth.
Multiple roots are normal. One root is fine. Fifteen roots are fine.

This document is advice, and only advice. It is here because "how do I decide whether this is a
branch or a tag" is a real question with a real answer, and getting it wrong is annoying to undo
even though the undo is cheap.

## The one rule worth keeping

**Path segments name the thing the work is about.** Not the discipline, not the phase, not the
platform.

The reason is stability. Whatever your product is made of — features, systems, areas of a map,
episodes, pillars — those things change slowly. The inventory system will still be the inventory
system after three redesigns. Discipline and platform, by contrast, cut across _everything_, so
promoting one to a path segment guarantees you duplicate the same branch under each of them, and
guarantees dead branches wherever a feature needs no art or no audio.

Product structure is a partition. Discipline is not.

## Level or facet? Three questions

**1. Does it need its own channel?**
Cross-cutting concerns get discussed in one place; a lens with its own channel covers that. If the
honest answer is "it needs a conversation of its own, about a specific deliverable", it is a level.

**2. Does it apply to more than one branch?**
If yes, it is a facet, always. `platform:switch` touches build, UI, and audio, so it can never be
a level without duplication.

**3. Would you ever want the total across siblings?**
"All art work" is a query over a facet. "The icon set is done" is a node with a state.

## What this looks like in practice

Here is a tree that follows the rule. It is an illustration, not a recommendation — the root names
are the part you should change first.

```
Game.Inventory
Game.Inventory.UI
Game.Inventory.UI.IconSet            discipline:art
Game.Inventory.UI.GridLayout         discipline:design, discipline:eng
Game.Inventory.Persistence           discipline:eng, risk:high
Game.Combat.Melee.HitReaction        discipline:anim
Game.Combat.HUD                      system:ui
Game.Audio.CombatMix                 discipline:audio
Tech.Build.PackagingSwitch           platform:switch
Ops.Release.Steam.StorePage          discipline:marketing
```

Note `Game.Audio.CombatMix`. Audio appears there as a _deliverable area the studio owns as a
product surface_, not as a discipline split of combat. If that distinction stops holding, it moves
under `Game.Combat` and keeps `discipline:audio`. The move is one `UPDATE` and every old path
keeps resolving — which is exactly why the taxonomy is allowed to be wrong.

## The shape that breaks

```
Game.Inventory.Design.UI
Art.Inventory.UI
Game.Inventory.Eng.UI
```

What breaks:

- The inventory UI now exists in three places with three channels, so the discussion fragments and
  nobody knows which one to mention.
- "What is the state of inventory UI?" has no answer — three nodes each have a state and no node
  owns the whole.
- Adding audio means a fourth parallel branch.
- A contractor who does both design and art has work in two branches.
- Renaming `Inventory` to `Loadout` takes three renames.
- `Art.*` as a root collides with `Game.*` for anything that is both.

## Segment naming

Slugs must be letters, digits, underscores, and hyphens, and must not start with a hyphen — that
is what Postgres `ltree` labels accept, and the hyphen rule keeps a segment from being mistaken
for a negation in the query language.

Beyond that, casing is your call. The slug derived from a title is PascalCase because something
has to be picked, but nothing enforces it and `first-pass` or `vertical_slice` are equally valid.

Segments read best as nouns naming a deliverable or an area. Verbs, status words (`Todo`,
`InProgress`), dates, and version numbers are all things that want to be facets or states instead.
Slugs are unique among siblings, case-insensitively.

Practical depth is four or five segments; nothing enforces that either, and going deeper usually
means a facet got skipped rather than that anything is broken.

## Moving is cheap, on purpose

A move or rename is one `UPDATE` rewriting every descendant path in a single statement. Every old
path resolves through `path_alias` forever, so links, bookmarks, and an agent's six-month-old
standing instruction all keep working.

Design your tree wrong on purpose if it gets you started. Fix it when it annoys you.
