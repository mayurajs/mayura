import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { parse } from 'yaml';
import { workspacePackages } from './bundle-package.mjs';
import { extensions } from './extensions.mjs';
import { evaluatePolicy, productionFindings, productionInventory, splitUnqualifiedProfiles, starterManifests } from './production-audit.mjs';

test('the real starter and SDK closures include required consumer overrides and block release', async () => {
  const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8').then(text => text.replaceAll('\r\n', '\n'));
  const policy = JSON.parse(await read('compatibility/production-audit.json'));
  const lock = parse(await read('pnpm-lock.yaml'));
  const starters = await starterManifests();
  const inventory = productionInventory(lock, await workspacePackages(), extensions(), {}, starters);
  const nuxt = inventory.roots.get('starter:nuxt (dependencies)');
  assert(nuxt.has('tar@8.2.0') && nuxt.has('minimatch@11.0.22'));
  for (const [extension, sdk, requiredPins] of [
    ['browser-stagehand', '@browserbasehq/stagehand', ['openai', 'undici']],
    ['sandbox-codesandbox', '@codesandbox/sdk', ['cross-spawn', 'js-yaml', 'lodash']],
    ['sandbox-northflank', '@northflank/js-client@0.13.0', ['tar']],
  ]) {
    const root = `@mayurajs/${extension}${extension === 'sandbox-northflank' ? '' : ' (optional peers)'}`;
    const versions = inventory.roots.get(root);
    const { qualifiedFindings } = splitUnqualifiedProfiles(inventory, [{ name: sdk, affected: [root] }], policy);
    assert.equal(qualifiedFindings.length, 1, root);
    const guide = await read(`docs/integrations/${extension}.md`);
    const snippet = guide.split('```json\n')[1].split('\n```')[0];
    assert.ok((await read(`extensions/${extension}/README.md`)).includes(snippet));
    const pins = new Set();
    const check = overrides => {
      for (const [name, value] of Object.entries(overrides)) {
        if (typeof value === 'object') check(value);
        else {
          pins.add(name);
          const matches = [...versions].filter(id => id.startsWith(`${name}@`));
          assert.deepEqual(matches, [`${name}@${value}`], `${root} ${name}`);
        }
      }
    };
    const overrides = JSON.parse(snippet).overrides;
    assert.ok(overrides[sdk]);
    assert.ok(overrides['mayura@1.5.0']?.hono && !overrides.mayura, 'Limit the Hono workaround to the affected release.');
    check(overrides[sdk]);
    for (const name of requiredPins) assert(pins.has(name), `Missing consumer override for ${sdk} > ${name}`);
    for (const [parent, children] of Object.entries(overrides)) if (parent !== sdk) check(children);
  }
});

test('real SDK entry points construct without a provider, browser or VM', async () => {
  const { Stagehand } = await import('@browserbasehq/stagehand');
  const { CodeSandbox } = await import('@codesandbox/sdk');
  const browser = new Stagehand({
    env: 'LOCAL', model: { modelName: 'openai/gpt-4o-mini', apiKey: 'offline-fixture' },
    disablePino: true, verbose: 0,
  });
  for (const method of ['init', 'observe', 'act', 'extract', 'close']) assert.equal(typeof browser[method], 'function');
  assert.equal(typeof new CodeSandbox('offline-fixture').sandboxes.create, 'function');
});

function fixture() {
  const common = {
    name: 'shared', manifest: { name: '@mayurajs/shared', dependencies: { extension: '1.0.0' } },
  };
  const consumer = {
    name: 'consumer', manifest: { name: '@mayurajs/consumer', dependencies: { '@mayurajs/shared': 'workspace:*' } },
  };
  const workspace = [{
    name: 'sdk', manifest: { dependencies: { zod: '4.6.7' } },
  }];
  const lock = {
    lockfileVersion: '9.0',
    importers: {
      'packages/sdk': {
        dependencies: { zod: { specifier: '4.6.7', version: '4.6.7' } },
        devDependencies: { dev: { specifier: '1.0.0', version: '1.0.0' } },
      },
      'extensions/shared': { dependencies: { extension: { specifier: '1.0.0', version: '1.0.0(workspace-peer@1.0.0)' } } },
      'extensions/consumer': { dependencies: { '@mayurajs/shared': { specifier: 'workspace:*', version: 'link:../shared' } } },
    },
    packages: {
      'zod@4.6.7': {}, 'platform-binary@1.0.0': {}, 'published-alias@1.0.0': {},
      'extension@1.0.0': { peerDependenciesMeta: { 'workspace-peer': { optional: true } } },
    },
    snapshots: {
      'zod@4.6.7': {},
      'platform-binary@1.0.0': {},
      'published-alias@1.0.0': {},
      'extension@1.0.0(workspace-peer@1.0.0)': {
        dependencies: { alias: 'published-alias@1.0.0' },
        optionalDependencies: { 'platform-binary': '1.0.0', 'workspace-peer': '1.0.0' },
      },
    },
  };
  return { lock, workspace, extensions: [common, consumer] };
}

test('includes published production dependencies, aliases, platform optionals and workspace links', () => {
  const { lock, workspace, extensions } = fixture();
  const { roots, versions } = productionInventory(lock, workspace, extensions);
  const dependencies = ['extension@1.0.0', 'platform-binary@1.0.0', 'published-alias@1.0.0', 'zod@4.6.7'];
  assert.deepEqual([...roots.get('mayura')], ['zod@4.6.7']);
  assert.deepEqual([...roots.get('@mayurajs/shared')].sort(), dependencies);
  assert.deepEqual([...roots.get('@mayurajs/consumer')].sort(), dependencies);
  assert.deepEqual([...versions.keys()].sort(), ['extension', 'platform-binary', 'published-alias', 'zod']);
});

test('starter application and build advisories block release without attributing them to core', async () => {
  const { lock, workspace, extensions } = fixture();
  const starter = { name: 'sample', manifest: {
    dependencies: { mayura: 'workspace:*', '@mayurajs/shared': 'workspace:*', server: '1.0.0' },
    devDependencies: { compiler: '2.0.0' }, optionalDependencies: { native: '3.0.0' },
  } };
  const path = 'packages/cli/starters/sample';
  const importer = lock.importers[path] = {
    dependencies: {
      mayura: { specifier: 'workspace:*', version: 'link:../../../mayura' },
      '@mayurajs/shared': { specifier: 'workspace:*', version: 'link:../../../../extensions/shared' },
      server: { specifier: '1.0.0', version: '1.0.0' },
    },
    devDependencies: { compiler: { specifier: '2.0.0', version: '2.0.0' } },
    optionalDependencies: { native: { specifier: '3.0.0', version: '3.0.0' } },
  };
  for (const key of ['server@1.0.0', 'archive@1.0.0', 'compiler@2.0.0', 'native@3.0.0']) {
    lock.packages[key] = {};
    lock.snapshots[key] = {};
  }
  lock.snapshots['server@1.0.0'].dependencies = { archive: '1.0.0' };
  const collect = () => productionInventory(lock, workspace, extensions, {}, [starter]);
  const inventory = collect();
  const runtime = inventory.roots.get('starter:sample (dependencies)');
  assert(runtime.has('extension@1.0.0') && runtime.has('zod@4.6.7'));
  assert.deepEqual([...inventory.roots.get('starter:sample (optionalDependencies)')], ['native@3.0.0']);
  const findings = await productionFindings(inventory, async () => Response.json({
    archive: [{ id: 1, severity: 'critical', vulnerable_versions: '<2' }],
    compiler: [{ id: 2, severity: 'high', vulnerable_versions: '<3' }],
  }));
  assert.deepEqual(findings.map(item => item.affected), [['starter:sample (dependencies)'], ['starter:sample (devDependencies)']]);
  assert.deepEqual((await evaluatePolicy(findings, { version: 1, exceptions: [] })).blocked, findings);
  importer.dependencies.mayura.version = 'link:../../../sdk';
  assert.throws(collect, /Unexpected starter link/u);
  delete lock.importers[path];
  assert.throws(collect, /Missing locked dependency/u);
});

test('refuses a missing snapshot and a mismatched locked manifest', () => {
  const { lock, workspace, extensions } = fixture();
  delete lock.snapshots['published-alias@1.0.0'];
  assert.throws(() => productionInventory(lock, workspace, extensions), /Missing lockfile snapshot/u);
  workspace[0].manifest.dependencies.zod = '4.6.8';
  assert.throws(() => productionInventory(lock, workspace, extensions), /Missing locked dependency/u);
});

test('includes embedded browser dependencies and resolved optional peers in separate profiles', () => {
  const { lock, workspace, extensions } = fixture();
  workspace[0].manifest.peerDependencies = { react: '^19.0.0' };
  extensions[0].manifest.peerDependencies = { mayura: 'workspace:^', 'vendor-sdk': '^2.0.0' };
  extensions[0].manifest.peerDependenciesMeta = { 'vendor-sdk': { optional: true } };
  lock.importers['.'] = { devDependencies: { react: { version: '19.0.1' }, 'vendor-sdk': { version: '2.0.1' } } };
  lock.importers['packages/inspector-ui'] = { dependencies: { 'browser-widget': { specifier: '1.0.0', version: '1.0.0' } } };
  for (const key of ['react@19.0.1', 'vendor-sdk@2.0.1', 'browser-widget@1.0.0', 'browser-child@1.0.0']) {
    lock.packages[key] = {};
    lock.snapshots[key] = {};
  }
  lock.snapshots['browser-widget@1.0.0'].dependencies = { 'browser-child': '1.0.0' };
  const inventory = productionInventory(lock, workspace, extensions, { 'browser-widget': '1.0.0' });
  assert.deepEqual([...inventory.roots.get('mayura')].sort(), ['browser-child@1.0.0', 'browser-widget@1.0.0', 'zod@4.6.7']);
  assert(inventory.roots.get('mayura (optional peers)').has('react@19.0.1'));
  assert(inventory.roots.get('@mayurajs/shared (optional peers)').has('vendor-sdk@2.0.1'));
  assert(inventory.roots.get('@mayurajs/shared (optional peers)').has('browser-child@1.0.0'));
  assert(!inventory.roots.get('@mayurajs/shared').has('vendor-sdk@2.0.1'));
  delete lock.importers['.'].devDependencies['vendor-sdk'];
  assert.throws(() => productionInventory(lock, workspace, extensions, { 'browser-widget': '1.0.0' }), /No locked runtime peer/u);
});

test('audits React in standalone UI installs and includes Mayura only in its optional profile', () => {
  const { lock, workspace, extensions } = fixture();
  extensions.push({ name: 'ui', manifest: { name: '@mayurajs/ui',
    peerDependencies: { mayura: 'workspace:^', react: '>=19 <20' },
    peerDependenciesMeta: { mayura: { optional: true } },
  } });
  lock.importers['extensions/ui'] = { dependencies: { react: { specifier: '>=19 <20', version: '19.0.1' } } };
  lock.packages['react@19.0.1'] = {};
  lock.snapshots['react@19.0.1'] = {};
  const { roots, optionalExtensionProfiles } = productionInventory(lock, workspace, extensions);
  assert.deepEqual([...roots.get('@mayurajs/ui')], ['react@19.0.1']);
  assert.deepEqual([...roots.get('@mayurajs/ui (optional peers)')].sort(), ['react@19.0.1', 'zod@4.6.7']);
  assert(!optionalExtensionProfiles.has('@mayurajs/ui'), 'Required React cannot qualify for an optional vendor SDK exclusion.');
});

test('reports unqualified SDK matches and retains the release gate for shared findings', async () => {
  const profile = '@mayurajs/shared (optional peers)';
  const finding = { name: 'vendor-sdk', version: '2.0.1', severity: 'high', id: 1 };
  const inventory = { optionalExtensionProfiles: new Set(['@mayurajs/shared']) };
  const policy = { version: 1, exceptions: [], unqualifiedOptionalProfiles: { '@mayurajs/shared': 'Security hold' } };
  const result = splitUnqualifiedProfiles(inventory, [
    { ...finding, affected: [profile] },
    { ...finding, id: 2, affected: [profile, 'mayura'] },
  ], policy);
  assert.deepEqual(result.unqualifiedFindings.map(item => item.affected), [[profile], [profile]]);
  assert.deepEqual((await evaluatePolicy(result.qualifiedFindings, policy)).blocked,
    [{ ...finding, id: 2, affected: ['mayura'] }]);
  assert.throws(() => splitUnqualifiedProfiles(inventory, [], {
    unqualifiedOptionalProfiles: { mayura: 'Invalid core exclusion' },
  }), /Only an optional extension profile/u);
});

test('submits exactly the production inventory to npm and identifies every affected publication', async () => {
  const { lock, workspace, extensions } = fixture();
  const inventory = productionInventory(lock, workspace, extensions);
  const report = await productionFindings(inventory, async (url, options) => {
    assert.equal(new URL(url).hostname, 'registry.npmjs.org');
    assert.deepEqual(JSON.parse(options.body), { extension: ['1.0.0'], 'platform-binary': ['1.0.0'], 'published-alias': ['1.0.0'], zod: ['4.6.7'] });
    return Response.json({
      extension: [
        { id: 11, severity: 'high', vulnerable_versions: '>=1.0.0 <1.0.1' },
        { id: 12, severity: 'moderate', vulnerable_versions: '<1.0.0' },
      ],
    });
  });
  assert.deepEqual(report, [{ id: 11, severity: 'high', name: 'extension', version: '1.0.0', affected: ['@mayurajs/shared', '@mayurajs/consumer'] }]);
  await assert.rejects(productionFindings(inventory, async () => new Response('', { status: 503 })), /HTTP 503/u);
  await assert.rejects(productionFindings(inventory, async () => Response.json([])), /Invalid npm audit response/u);
  await assert.rejects(productionFindings(inventory, async () => Response.json({ extension: [{ id: 11, severity: 'new', vulnerable_versions: '*' }] })), /Invalid npm advisory/u);
});

test('blocks high and critical findings and requires a verified, expiring exception for moderate findings', async () => {
  const finding = { name: 'extension', version: '1.0.0', id: 41, severity: 'moderate' };
  const review = 'https://github.com/mayurajs/mayura/pull/1#pullrequestreview-2';
  const exception = { name: 'extension', version: '1.0.0', id: 41, reason: 'Fixture risk assessment', review, expiresOn: '2026-12-01' };
  const policy = { version: 1, exceptions: [exception] };
  const now = Date.parse('2026-11-23T00:00:00Z');
  const high = { ...finding, severity: 'high' };
  const critical = { ...finding, severity: 'critical' };
  const differentVersion = { ...finding, version: '1.0.1' };
  const result = await evaluatePolicy([finding, high, critical, differentVersion, { ...finding, severity: 'low' }], policy, {
    now,
    approved: async approval => {
      assert.deepEqual(approval, { review, marker: 'Approve moderate extension@1.0.0 npm:41 until 2026-12-01' });
      return true;
    },
  });
  assert.deepEqual(result.blocked, [high, critical, differentVersion]);
  assert.deepEqual(result.excepted, [{ ...finding, expiresOn: '2026-12-01' }]);
  assert.deepEqual((await evaluatePolicy([finding], policy, { now, approved: async () => false })).blocked, [finding]);
  assert.deepEqual((await evaluatePolicy([finding], { version: 1, exceptions: [] }, { now })).blocked, [finding]);
  await assert.rejects(evaluatePolicy([], policy, { now: Date.parse('2026-12-01T00:00:00Z') }), /Expired exception/u);
  await assert.rejects(evaluatePolicy([], { version: 1, exceptions: [{ ...exception, expiresOn: '2027-02-30' }] }, { now }), /Invalid UTC expiry/u);
});
