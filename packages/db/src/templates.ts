import { readdir, readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { templateSchema, type Template } from '@lattice/schema';

/**
 * Starter templates are plain data (D1).
 *
 * The design doc proposed four fixed roots. The studio rejected that, and correctly: a tool that
 * seeds its own taxonomy is a tool that asks the user to think the way it does. So nothing is
 * created by migration, and a template is a JSON file with no privileged status — read it, edit
 * it, apply it, or delete the directory. Applying one is `@lattice/core`'s `applyTemplate`,
 * which goes through the same `createNode` path a human would, so a templated tree and a
 * hand-built tree are indistinguishable afterwards.
 *
 * This module only finds and parses the files. It deliberately contains no application logic,
 * because `packages/db` must not need to know how a node is created.
 */

export const TEMPLATES_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'templates');

export async function listTemplates(dir: string = TEMPLATES_DIR): Promise<string[]> {
  const entries = await readdir(dir);
  return entries
    .filter((f) => f.endsWith('.json'))
    .map((f) => f.replace(/\.json$/, ''))
    .sort();
}

/** Accepts a bare template name (`game-studio`) or a path to a JSON file. */
export async function loadTemplate(nameOrPath: string): Promise<Template> {
  const file =
    nameOrPath.endsWith('.json') || isAbsolute(nameOrPath)
      ? nameOrPath
      : join(TEMPLATES_DIR, `${nameOrPath}.json`);
  const raw = await readFile(file, 'utf8');
  return templateSchema.parse(JSON.parse(raw));
}
