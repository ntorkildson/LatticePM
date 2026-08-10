import type { LatticeService } from '@lattice/core';
import type { Principal } from '@lattice/schema';

/**
 * A small studio tree, built through the service exactly as a client would build it.
 *
 * Deliberately not a SQL fixture. Every node here has a real creation event, a real channel, and
 * a real workflow-derived state, so the tests that read activity and rollups are reading data the
 * system produced rather than data a fixture asserted into existence.
 *
 *   Game                              area
 *     Inventory                       feature   active
 *       UI                            task      active   @dana   system:ui, milestone:vertical-slice
 *         DragDrop                    task      blocked  @dana
 *         ControllerNav               task      active
 *         IconSet                     task      done
 *       Persistence                   task      idea
 *   Tech
 *     Pipeline
 *       AssetImport                   task      active   -- blocks Game.Inventory.UI
 *       Retired                       task      done     -- also blocks UI, but is resolved
 */
export interface Fixture {
  dana: Principal;
  ids: Record<string, string>;
}

export async function seedStudioTree(
  service: LatticeService,
  actor: Principal,
  dana: Principal,
): Promise<Fixture> {
  const ids: Record<string, string> = {};

  await service.createFacetKey(actor, {
    key: 'system',
    description: 'Which system a piece of work belongs to',
    values: ['ui', 'audio'],
  });
  await service.createFacetKey(actor, {
    key: 'milestone',
    values: ['vertical-slice', 'ship'],
  });
  await service.createFacetKey(actor, {
    key: 'discipline',
    values: ['art', 'eng', 'design'],
  });

  const create = async (
    parent: string | undefined,
    title: string,
    kind: string,
    extra: Record<string, unknown> = {},
  ): Promise<string> => {
    const created = await service.createNode(actor, {
      ...(parent === undefined ? {} : { parent: { path: parent } }),
      title,
      kind,
      ...extra,
    });
    ids[created.node.path] = created.node.id;
    return created.node.path;
  };

  await create(undefined, 'Game', 'area');
  await create('Game', 'Inventory', 'feature', {
    objective: 'Ship a grid inventory good enough for the vertical slice.',
  });
  await create('Game.Inventory', 'UI', 'task', {
    objective: 'Grid inventory with drag-drop, controller nav, and switch-safe text sizes.',
    assigneeId: dana.id,
  });
  await create('Game.Inventory.UI', 'DragDrop', 'task', { assigneeId: dana.id });
  await create('Game.Inventory.UI', 'ControllerNav', 'task');
  await create('Game.Inventory.UI', 'IconSet', 'task');
  await create('Game.Inventory', 'Persistence', 'task');
  await create(undefined, 'Tech', 'area');
  await create('Tech', 'Pipeline', 'area');
  await create('Tech.Pipeline', 'AssetImport', 'task');
  await create('Tech.Pipeline', 'Retired', 'task');

  await service.setState(actor, { node: { path: 'Game.Inventory' }, state: 'active' });
  await service.setState(actor, { node: { path: 'Game.Inventory.UI' }, state: 'active' });
  await service.setState(actor, { node: { path: 'Game.Inventory.UI.DragDrop' }, state: 'blocked' });
  await service.setState(actor, {
    node: { path: 'Game.Inventory.UI.ControllerNav' },
    state: 'active',
  });
  await service.setState(actor, { node: { path: 'Game.Inventory.UI.IconSet' }, state: 'done' });
  await service.setState(actor, { node: { path: 'Tech.Pipeline.AssetImport' }, state: 'active' });
  await service.setState(actor, { node: { path: 'Tech.Pipeline.Retired' }, state: 'done' });

  await service.patchNode(actor, { path: 'Game.Inventory.UI' }, { progress: 60 });

  await service.setFacet(actor, {
    node: { path: 'Game.Inventory.UI' },
    key: 'system',
    value: 'ui',
  });
  await service.setFacet(actor, {
    node: { path: 'Game.Inventory.UI' },
    key: 'milestone',
    value: 'vertical-slice',
  });
  await service.setFacet(actor, {
    node: { path: 'Game.Inventory.UI.IconSet' },
    key: 'discipline',
    value: 'art',
  });

  // A live blocker and a resolved one, so a brief can tell them apart.
  await service.createEdge(actor, {
    kind: 'blocks',
    src: { path: 'Tech.Pipeline.AssetImport' },
    dst: { path: 'Game.Inventory.UI' },
    note: 'controller nav needs SVG import',
  });
  await service.createEdge(actor, {
    kind: 'blocks',
    src: { path: 'Tech.Pipeline.Retired' },
    dst: { path: 'Game.Inventory.UI' },
  });
  await service.createEdge(actor, {
    kind: 'relates-to',
    src: { path: 'Game.Inventory.UI' },
    dst: { path: 'Game.Inventory.Persistence' },
  });

  return { dana, ids };
}
