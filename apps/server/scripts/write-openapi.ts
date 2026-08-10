import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { buildServer } from '../src/app.js';

/**
 * Write the generated OpenAPI document to disk.
 *
 *   pnpm --filter @lattice/server openapi -- openapi.json
 *
 * The document is generated from the running route table, so this is a snapshot of the server,
 * not a separate artefact that can disagree with it. Useful for feeding client generators and
 * for reviewing an API change as a diff.
 */
async function main(): Promise<void> {
  // pnpm passes its own `--` separator through; skip it so `-- openapi.json` works.
  const target = resolve(process.argv.slice(2).find((arg) => arg !== '--') ?? 'openapi.json');

  // Realtime off and no listener: this only needs the route table, and starting a
  // `LISTEN/NOTIFY` connection to generate a document would be theatre.
  const server = await buildServer({ realtime: false, config: { logLevel: 'silent' } });
  try {
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, `${JSON.stringify(server.openApiDocument(), null, 2)}\n`, 'utf8');
    console.log(`wrote ${target} (${server.routes.length} operations)`);
  } finally {
    await server.close();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
