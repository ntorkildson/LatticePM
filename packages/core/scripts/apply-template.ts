import { connect, listTemplates, loadTemplate } from '@lattice/db';
import { LatticeService } from '../src/service.js';
import { applyTemplate } from '../src/templates.js';
import { ensurePrincipal } from '../src/principals.js';

/**
 * Apply a starter template (D1). Nothing runs this for you.
 *
 *   pnpm db:template --list
 *   pnpm db:template game-studio --dry-run
 *   pnpm db:template game-studio
 *   pnpm db:template ./my-studio.json
 */

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--')));
const [name] = args.filter((a) => !a.startsWith('--'));

if (flags.has('--list')) {
  for (const template of await listTemplates()) console.log(template);
  process.exit(0);
}

if (name === undefined) {
  console.error(
    'usage: pnpm db:template <name-or-path> [--dry-run]\n' +
      '       pnpm db:template --list\n\n' +
      'Templates are optional starting points. Read packages/db/templates/README.md first.',
  );
  process.exit(1);
}

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set. See .env.example.');
  process.exit(1);
}

const template = await loadTemplate(name);

if (flags.has('--dry-run')) {
  console.log(`template: ${template.name}`);
  console.log(template.description);
  console.log(`\nworkflows:  ${template.workflows.map((w) => w.key).join(', ') || '(none)'}`);
  console.log(`node kinds: ${template.nodeKinds.map((k) => k.key).join(', ') || '(none)'}`);
  console.log(`facets:     ${template.facets.map((f) => f.key).join(', ') || '(none)'}`);
  console.log(`\nnodes (${template.nodes.length}):`);
  for (const node of template.nodes) {
    console.log(`  ${node.path}${node.facets.length > 0 ? `   ${node.facets.join(' ')}` : ''}`);
  }
  console.log('\nNothing was written. Drop --dry-run to apply.');
  process.exit(0);
}

const { db, close } = connect({ connectionString: url });
try {
  const service = new LatticeService({ db });
  // Templates are applied by a service principal so the event log says so, rather than
  // attributing a fifteen-node tree to whoever happened to run the command.
  const principal = await ensurePrincipal(db, {
    kind: 'service',
    handle: 'template-applier',
    displayName: 'Template applier',
    // Applying a template creates workflows, node kinds, and facet keys, and all three are
    // `admin` actions under the M2 role policy. A `member` here would fail on the first
    // workflow with a permission error that says nothing about templates.
    role: 'admin',
  });

  const result = await applyTemplate(service, principal, template);
  console.log(`workflows created:   ${result.workflowsCreated.join(', ') || '(none)'}`);
  console.log(`node kinds created:  ${result.nodeKindsCreated.join(', ') || '(none)'}`);
  console.log(`facet keys created:  ${result.facetKeysCreated.join(', ') || '(none)'}`);
  console.log(`facet values added:  ${result.facetValuesCreated}`);
  console.log(`nodes created:       ${result.nodesCreated.length}`);
  if (result.nodesSkipped.length > 0) {
    console.log(`nodes already present: ${result.nodesSkipped.join(', ')}`);
  }
} finally {
  await close();
}
