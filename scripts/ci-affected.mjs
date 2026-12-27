// Imported before installation in the scope and gate jobs. Use only Node builtins and
// the same lazy, dependency-free manifest inventory used for release planning.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extensions } from './extensions.mjs';

const validName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const fields = ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies'];

/** Resolve reverse edges to a fixed point, including peers and test-only consumers. */
export function dependentExtensions(seed, inventory) {
  const reverse = new Map();
  for (const { name, manifest } of inventory) {
    assert(validName.test(name) && manifest.name === '@mayurajs/' + name && !reverse.has(name),
      'Invalid extension identity.');
    reverse.set(name, new Set());
  }
  assert(typeof seed === 'string' && reverse.has(seed), 'Unknown affected extension.');
  for (const { name, manifest } of inventory) {
    for (const field of fields) {
      const dependencies = manifest[field] ?? {};
      assert(typeof dependencies === 'object' && !Array.isArray(dependencies));
      for (const [key, value] of Object.entries(dependencies)) {
        assert(typeof value === 'string' && !value.includes('@mayurajs/'), 'Unresolved extension alias.');
        if (!key.startsWith('@mayurajs/')) continue;
        const target = key.slice('@mayurajs/'.length);
        assert(reverse.has(target), 'Unresolved extension dependency.');
        reverse.get(target).add(name);
      }
    }
  }
  const selected = new Set([seed]);
  // Set iteration visits additions, even when consumers precede their dependencies.
  for (const name of selected) for (const dependent of reverse.get(name)) selected.add(dependent);
  return [...selected].sort();
}

/** Recompute the same plan in every job. Only a validated directory name crosses job boundaries. */
export function affectedPlan(seed, root = fileURLToPath(new URL('../', import.meta.url))) {
  const inventory = extensions(root);
  const names = dependentExtensions(seed, inventory);
  const tests = names.map(name => 'extensions/' + name + '/test/');
  const services = [];
  for (const { name, directory } of inventory) {
    if (!names.includes(name)) continue;
    const files = readdirSync(join(directory, 'test'), { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.test.ts'));
    assert(files.length, 'Missing extension tests.');
    if (files.some(file => file.name.endsWith('.integration.test.ts'))) services.push('extensions/' + name + '/test/');
  }
  // These consumers reference extensions outside the extension manifest graph.
  if (names.includes('authz-http')) tests.push('packages/server/test/authorization.test.ts');
  if (names.includes('storage-d1')) tests.push('packages/cli/test/framework-starters.test.ts');
  if (names.some(name => name.startsWith('deploy-'))) tests.push('packages/cli/test/deploy.test.ts');
  tests.push('packages/consumer-tests/test/public-api-classification.test.ts');
  const directory = join(root, 'packages/cli/starters');
  const starters = readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory())
    .map(entry => entry.name).filter(starter => {
      assert(validName.test(starter), 'Invalid starter identity.');
      const manifest = JSON.parse(readFileSync(join(directory, starter, 'package.json'), 'utf8'));
      return fields.some(field => names.some(name => Object.hasOwn(manifest[field] ?? {}, '@mayurajs/' + name)));
    }).sort();
  return { names, tests, services, starters };
}
