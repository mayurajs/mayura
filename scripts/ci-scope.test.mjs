import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { classifyChangedPaths, classifyCiScope, classifyDevPaths } from './ci-scope.mjs';
import { affectedPlan, dependentExtensions } from './ci-affected.mjs';
import { extensions } from './extensions.mjs';
import { plan } from './ci-parallel.mjs';

const website = { scope: 'website', website: true, website_docs: false };
const documentation = { ...website, website_docs: true };
const full = { scope: 'full', website: false, website_docs: false };
const fullWithWebsite = { ...full, website: true };

function repository(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'mayura-ci-scope-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (path, content) => {
    const file = join(cwd, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  const commit = message => {
    git('add', '--all');
    git('commit', '--no-gpg-sign', '--message', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '--template=', '-b', 'main');
  git('config', 'user.email', 'tests@example.com');
  git('config', 'user.name', 'Mayura CI test');
  git('config', 'core.autocrlf', 'false');
  git('config', 'core.hooksPath', '.git/no-hooks');
  git('config', 'commit.gpgsign', 'false');
  write('packages/runtime.ts', 'export {};\n');
  write('site/content/home.md', 'Mayura\n');
  return { cwd, git, write, commit, initial: commit('Initial files') };
}

const push = (before, after) => ({ ref: 'refs/heads/dev', before, after, created: false, deleted: false, forced: false });

test('the standalone site and documentation share the fast path', () => {
  assert.deepEqual(classifyChangedPaths(['site/src/a component.tsx']), website);
  assert.deepEqual(classifyChangedPaths(['site/content/guides/new.md']), { ...website, website_docs: true });
  assert.deepEqual(classifyChangedPaths(['site/src/x.tsx', 'site/snippets/agent.ts']), { ...website, website_docs: true });
  assert.deepEqual(classifyChangedPaths(['packages/core/src/index.ts']), full);
  for (const path of ['extensions/ui/src/index.ts', 'packages/cli/ui/example.tsx',
    'scripts/docs-index.mjs', 'scripts/ui-registry.mjs', 'package.json', 'LICENSE', 'NOTICE',
    '.github/workflows/site.yml', '.github/actions/check-site/action.yml']) {
    assert.deepEqual(classifyChangedPaths([path]), fullWithWebsite, path);
  }
  for (const path of ['docs/guides/usage.md', 'doc/intro.md', 'llms.txt']) {
    assert.deepEqual(classifyChangedPaths([path]), documentation);
    assert.deepEqual(classifyChangedPaths(['site/src/home.tsx', path]), documentation);
    assert.deepEqual(classifyChangedPaths([path, 'packages/runtime.ts']), { ...fullWithWebsite, website_docs: true });
  }
  for (const path of ['docs-copy/example.md', 'docx/intro.md', 'llms.txt.bak', 'packages/docs/index.ts',
    'scripts/docs-index.mjs', '.github/workflows/ci.yml', 'release-plans/docs.json', 'pnpm-lock.yaml']) {
    assert.equal(classifyChangedPaths(['docs/README.md', path]).scope, 'full', path);
  }
  assert.deepEqual(classifyChangedPaths(['site-copy/example.md']), full);
  assert.deepEqual(classifyChangedPaths(['\uFEFFsite/content/guides/new.md']), full);
  assert.deepEqual(classifyChangedPaths([]), website);
});

test('one known extension qualifies on dev only, with additive site and service checks', () => {
  const google = 'extensions/provider-google/src/index.ts';
  const isolated = { scope: 'affected', affected: 'provider-google', services: false, website: false, website_docs: false };
  assert.deepEqual(classifyDevPaths([google]), isolated);
  assert.deepEqual(classifyDevPaths([google, 'docs/foo.md']), { ...isolated, website: true, website_docs: true });
  assert.deepEqual(classifyDevPaths(['extensions/ui/src/composer.tsx']), { ...isolated, affected: 'ui', website: true });
  assert.deepEqual(classifyDevPaths(['extensions/storage-mongodb/src/index.ts']), {
    ...isolated, affected: 'storage-mongodb', services: true });
  assert.deepEqual(classifyChangedPaths([google]), full);
  for (const path of ['extensions/ui/src/composer.tsx', 'extensions/provider-google/package.json',
    'extensions/provider-google/tsconfig.json', 'extensions/provider-google/test/missing.test.ts',
    'extensions/not-installed/src/foo.ts', 'extensions/provider-google/src/../package.json', 'pnpm-lock.yaml',
    'packages/core/src/index.ts', 'scripts/ci-affected.mjs', '.github/workflows/ci.yml', 'release-plans/a.json']) {
    assert.equal(classifyDevPaths([google, path]).scope, 'full', path);
  }
});

test('verified PR and push use the extension graph on dev and full CI on main', t => {
  const { cwd, git, write, commit } = repository(t);
  write('extensions/demo/package.json', JSON.stringify({ name: '@mayurajs/demo' }));
  write('extensions/demo/test/demo.test.ts', 'export {};');
  write('packages/cli/starters/demo/package.json', '{}');
  const base = commit('Add the package');
  git('switch', '-c', 'topic');
  write('extensions/demo/src/index.ts', 'export {};');
  const topic = commit('Change the extension');
  git('switch', 'main');
  git('merge', '--no-ff', '--no-edit', 'topic');
  const head = git('rev-parse', 'HEAD');
  const options = { cwd, expectedHead: head };
  for (const ref of ['dev', 'main']) {
    const expected = ref === 'dev' ? { ...full, scope: 'affected', affected: 'demo', services: false } : full;
    const event = { pull_request: { base: { ref, sha: base }, head: { sha: topic } } };
    assert.deepEqual(classifyCiScope('pull_request', event, options), expected);
    assert.deepEqual(classifyCiScope('push', { ...push(base, head), ref: 'refs/heads/' + ref }, options), expected);
  }
  git('mv', 'extensions/demo/src/index.ts', 'extensions/demo/src/other.ts');
  const moved = commit('Rename the module');
  assert.deepEqual(classifyCiScope('push', push(head, moved), { cwd, expectedHead: moved }), full);
});

test('reverse dependencies cover transitive, duplicate, optional, peer and test edges', () => {
  const entry = (name, fields = {}) => ({ name, manifest: { name: '@mayurajs/' + name, ...fields } });
  const edge = name => ({ ['@mayurajs/' + name]: 'workspace:*' });
  const graph = [entry('e', { devDependencies: edge('d') }), entry('d', { peerDependencies: edge('c') }),
    entry('c', { optionalDependencies: edge('b') }), entry('b', { dependencies: edge('a') }),
    entry('a', { devDependencies: edge('e') }), entry('unrelated')];
  assert.deepEqual(dependentExtensions('a', graph), ['a', 'b', 'c', 'd', 'e']);
  assert.throws(() => dependentExtensions('a', graph.slice(1)));
  assert.throws(() => dependentExtensions('a', [...graph, entry('a')]));
  assert.throws(() => dependentExtensions('a', [entry('a', { dependencies: { other: 'npm:@mayurajs/b' } })]));
});

test('every real extension resolves to a bounded test and install plan before setup', () => {
  const inventory = extensions();
  assert(inventory.length > 100);
  for (const { name } of inventory) {
    const selection = affectedPlan(name);
    assert(selection.names.includes(name));
    for (const item of selection.names) assert(selection.tests.includes('extensions/' + item + '/test/'));
  }
  assert.deepEqual(affectedPlan('provider-openai').names, ['gateway-cloudflare', 'gateway-helicone',
    'gateway-litellm', 'gateway-openrouter', 'gateway-portkey', 'gateway-vercel', 'provider-azure', 'provider-openai']);
  assert.deepEqual(affectedPlan('sandbox-e2b').names, ['sandbox-e2b', 'sandbox-e2b-desktop']);
  assert.deepEqual(affectedPlan('storage-d1').starters, ['hono']);
  assert.deepEqual(affectedPlan('vector-pinecone').starters, ['rag-modal-pinecone']);
  assert(affectedPlan('authz-http').tests.includes('packages/server/test/authorization.test.ts'));
  const [tests, bundle] = plan(['affected'], 'provider-openai');
  assert(tests[0].includes('extensions/gateway-litellm/test/'));
  assert.deepEqual(bundle[0].slice(-3), ['test:bundle', '--affected', 'provider-openai']);
  assert.deepEqual(plan(['services'], 'storage-mongodb'), [[['--timeout-minutes', '30', '--', 'pnpm',
    'test:integration', '--reporter=verbose', 'extensions/storage-mongodb/test/']]]);
  assert.throws(() => plan(['services'], 'ui'));
  for (const seed of ['', 'unknown', '../ui', 'ui\nservices=false', '--help', 'ui&echo']) {
    assert.throws(() => plan(['affected'], seed));
  }
});

test('push classification includes every commit in the exact push range', t => {
  const { cwd, write, commit, initial } = repository(t);
  write('packages/runtime.ts', 'export const version = 1;\n');
  const framework = commit('Change framework');
  write('site/src/banner.tsx', 'export const title = "Mayura";\n');
  const head = commit('Change website');
  const classify = event => classifyCiScope('push', event, { cwd, expectedHead: head });

  assert.deepEqual(classify(push(framework, head)), website);
  assert.deepEqual(classify(push(initial, head)), fullWithWebsite);
  assert.deepEqual(classify({ ...push(framework, head), forced: true }), fullWithWebsite);
  assert.deepEqual(classify({ ...push(framework, head), created: true }), fullWithWebsite);
  assert.deepEqual(classify({ ...push(framework, head), deleted: true }), fullWithWebsite);
  assert.deepEqual(classify(push(framework, initial)), fullWithWebsite);
  assert.deepEqual(classify(push(head, head)), fullWithWebsite);
  assert.deepEqual(classify(push('0'.repeat(40), head)), fullWithWebsite);
  assert.deepEqual(classify(push('a'.repeat(40), head)), fullWithWebsite);
  assert.deepEqual(classify({ ...push(framework, head), ref: 'refs/tags/v1.4.2' }), fullWithWebsite);
  assert.deepEqual(classifyCiScope('push', push(framework, head), { cwd, expectedHead: initial }), fullWithWebsite);
});

test('docs, their generated index and the roadmap use documentation checks on PRs and pushes', t => {
  const { cwd, git, write, commit, initial } = repository(t);
  git('switch', '-c', 'docs/update');
  write('docs/README.md', 'Overview\n');
  write('docs/project/whats-new.md', 'What changed\n');
  write('llms.txt', 'Index\n');
  write('site/src/routes/roadmap/index.tsx', 'export {};\n');
  const topic = commit('Update release documentation');
  git('switch', 'main');
  git('merge', '--no-ff', '--no-edit', 'docs/update');
  const head = git('rev-parse', 'HEAD');
  const event = { pull_request: { base: { ref: 'dev', sha: initial }, head: { sha: topic } } };
  assert.deepEqual(classifyCiScope('pull_request', event, { cwd, expectedHead: head }), documentation);
  assert.deepEqual(classifyCiScope('push', push(initial, head), { cwd, expectedHead: head }), documentation);
  git('mv', 'packages/runtime.ts', 'docs/runtime.ts');
  const moved = commit('Move a source file into documentation');
  assert.deepEqual(classifyCiScope('push', push(head, moved), { cwd, expectedHead: moved }),
    { ...fullWithWebsite, website_docs: true });
});

test('renaming framework source into the website still runs the framework matrix', t => {
  const { cwd, git, commit, initial } = repository(t);
  git('mv', 'packages/runtime.ts', 'site/runtime.ts');
  const head = commit('Move framework source into the website');
  assert.deepEqual(classifyCiScope('push', push(initial, head), { cwd, expectedHead: head }), fullWithWebsite);
});

test('a verified history sync with identical files uses the website checks on the PR and push', t => {
  const { cwd, git, initial } = repository(t);
  git('switch', '-c', 'release');
  git('commit', '--no-gpg-sign', '--allow-empty', '-m', 'Release marker');
  const release = git('rev-parse', 'HEAD');
  git('switch', 'main');
  git('merge', '--no-ff', '--no-edit', 'release');
  const head = git('rev-parse', 'HEAD');
  const event = { pull_request: { base: { ref: 'dev', sha: initial }, head: { sha: release } } };
  assert.deepEqual(classifyCiScope('pull_request', event, { cwd, expectedHead: head }), website);
  assert.deepEqual(classifyCiScope('push', push(initial, head), { cwd, expectedHead: head }), website);
});

test('a leading UTF-8 marker in a Git path is part of the filename', t => {
  const { cwd, write, commit, initial } = repository(t);
  write('\uFEFFsite/banner.md', 'This directory is outside site/.\n');
  const head = commit('Add lookalike path');
  assert.deepEqual(classifyCiScope('push', push(initial, head), { cwd, expectedHead: head }), full);
});

test('PR classification uses the checked-out merge result and both verified parents', t => {
  const { cwd, git, write, commit, initial } = repository(t);
  git('switch', '-c', 'topic');
  write('site/content/home.md', 'New copy\n');
  const topic = commit('Change website');
  git('switch', 'main');
  write('packages/runtime.ts', 'export const baseChange = true;\n');
  const base = commit('Update base branch');
  git('merge', '--no-ff', '--no-edit', 'topic');
  const head = git('rev-parse', 'HEAD');
  const event = { pull_request: { base: { ref: 'main', sha: base }, head: { sha: topic } } };
  const classify = payload => classifyCiScope('pull_request', payload, { cwd, expectedHead: head });

  assert.deepEqual(classify(event), { ...website, website_docs: true });
  assert.deepEqual(classify({ pull_request: { ...event.pull_request, base: { ref: 'main', sha: initial } } }), fullWithWebsite);
  assert.deepEqual(classify({ pull_request: { ...event.pull_request, head: { sha: initial } } }), fullWithWebsite);
  assert.deepEqual(classify({}), fullWithWebsite);
});

test('the CLI forces full qualification for manual runs and merge queues', t => {
  const { cwd, write, commit, initial } = repository(t);
  write('site/src/new.ts', 'export {};\n');
  const head = commit('Change website');
  write('push.json', JSON.stringify(push(initial, head)));
  const script = fileURLToPath(new URL('./ci-scope.mjs', import.meta.url));
  const classify = (eventName, eventPath) => {
    const output = join(cwd, `${eventName}.output`);
    execFileSync(process.execPath, [script], { cwd, env: { ...process.env, GITHUB_EVENT_NAME: eventName,
      GITHUB_EVENT_PATH: join(cwd, eventPath), GITHUB_SHA: head, GITHUB_OUTPUT: output } });
    return readFileSync(output, 'utf8');
  };

  assert.equal(classify('push', 'push.json'), 'scope=website\nwebsite=true\nwebsite_docs=false\n');
  assert.equal(classify('workflow_dispatch', 'push.json'), 'scope=full\nwebsite=true\nwebsite_docs=false\n');
  assert.equal(classify('merge_group', 'push.json'), 'scope=full\nwebsite=true\nwebsite_docs=false\n');
  assert.equal(classify('pull_request', 'missing.json'), 'scope=full\nwebsite=true\nwebsite_docs=false\n');
});
