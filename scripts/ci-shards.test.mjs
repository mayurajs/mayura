import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bundleExtensions, bundleShard } from './ci-shards.mjs';
import { extensions } from './extensions.mjs';
import { createVitest } from 'vitest/node';
import { plan, runParallel } from './ci-parallel.mjs';

for (const service of [false, true]) test(`Vitest covers the complete ${service ? 'service' : 'local'} inventory exactly once`, { timeout: 30_000 }, async () => {
  let inventory; const partitions = []; const projects = new Set();
  for (const index of [1, 2]) {
    const context = await createVitest({ run: true, watch: false, shard: `${index}/2`, ...(service ? { project: ['integration'] } : {}) });
    try {
      const specifications = await context.globTestSpecifications();
      const key = specification => `${specification.project.name}:${specification.moduleId}`;
      specifications.forEach(specification => projects.add(specification.project.name));
      const all = specifications.map(key).sort();
      if (inventory) assert.deepEqual(all, inventory); else inventory = all;
      const sequencer = new context.config.sequence.sequencer(context);
      const partition = await sequencer.shard(specifications);
      const ordered = await sequencer.sort(partition);
      assert.deepEqual(ordered.map(key).sort(), partition.map(key).sort());
      assert.deepEqual((await sequencer.shard([...specifications].reverse())).map(key), partition.map(key));
      partitions.push(ordered.map(key));
    } finally { await context.close(); }
  }
  assert(inventory.length > 0);
  assert.deepEqual([...projects].sort(), service ? ['integration'] : ['integration', 'unit']);
  const heavy = service ? ['dynamodb.integration.test.ts', 'mongo.integration.test.ts'] : ['d1.integration.test.ts', 'local.test.ts'];
  for (const [index, file] of heavy.entries()) assert(partitions[index][0].endsWith('/' + file), partitions[index][0]);
  assert.deepEqual(partitions.flat().sort(), inventory);
  assert.equal(new Set(partitions.flat()).size, inventory.length);
});

test('the two parallel plans run all original commands with their exact partition and timeouts', async () => {
  for (const shard of ['1/2', '2/2']) {
    assert.deepEqual(plan([shard]), [
      [['--timeout-minutes', '40', '--', 'pnpm', 'test', '--shard=' + shard]],
      [['--timeout-minutes', '35', '--', 'pnpm', 'test:bundle', '--shard', shard]],
    ]);
  }
  assert.deepEqual(plan(['consumers']).flat().map(args => args.join(' ')), [
    '-- pnpm test:consumer', '-- pnpm test:consumer:optional', '-- pnpm test:consumer:storage', '-- pnpm test:templates',
  ]);
  for (const args of [[], ['1/3'], ['1/2', '--skip'], ['consumers&echo']]) assert.throws(() => plan(args));
  const seen = []; let active = 0; let peak = 0;
  await runParallel(['consumers'], async args => {
    seen.push(args); peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve)); active--;
  }, () => {});
  assert.equal(peak, 2);
  assert.deepEqual(seen.sort(), plan(['consumers']).flat().sort());
});

test('a failure in either concurrent stream fails the job after the sibling drains', async () => {
  for (const args of [['consumers'], ['1/2']]) {
    const streams = plan(args);
    for (const failed of streams.flat()) {
      const completed = [];
      await assert.rejects(runParallel(args, async command => {
        if (command.join(' ') === failed.join(' ')) throw new Error('fixture failure');
        await new Promise(resolve => setImmediate(resolve)); completed.push(command);
      }, () => {}), AggregateError);
      const sibling = streams.find(stream => !stream.includes(failed));
      for (const command of sibling) assert(completed.some(done => done.join(' ') === command.join(' ')));
    }
  }
});

test('every real extension is checked exactly once across the bundle shards', () => {
  const names = extensions().map(extension => extension.name);
  assert.deepEqual(bundleExtensions(names, bundleShard([])), [...names].sort());
  for (const count of [2, 3, 8]) {
    const partitions = Array.from({ length: count }, (_, index) => bundleExtensions(names, bundleShard(['--shard', `${index + 1}/${count}`])));
    assert.deepEqual(partitions.flat().sort(), [...names].sort());
    assert.equal(new Set(partitions.flat()).size, names.length);
    assert(Math.max(...partitions.map(partition => partition.length)) - Math.min(...partitions.map(partition => partition.length)) <= 1);
    for (let index = 0; index < count; index++) {
      assert.deepEqual(bundleExtensions([...names].reverse(), { index: index + 1, count }), partitions[index]);
    }
  }
});

test('malformed shard options and empty or duplicate inventories fail closed', () => {
  for (const args of [['--shard'], ['--shard', '0/2'], ['--shard', '3/2'], ['--shard', '1/9'], ['--shard', '1/2', '--skip'], ['--unknown', '1/2'], ['--shard', '1/2;echo']]) {
    assert.throws(() => bundleShard(args));
  }
  for (const names of [[], ['same', 'same'], ['']]) assert.throws(() => bundleExtensions(names, { index: 1, count: 1 }));
  assert.throws(() => bundleExtensions(['one'], { index: 1, count: 2 }));
});
