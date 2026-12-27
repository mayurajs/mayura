import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';
import { assertQualification, QUALIFICATION_LANES } from './ci-qualification.mjs';

test('source style covers all scopes while coverage instrumentation stays opt-in', () => {
  const workflow = name => parse(readFileSync(new URL('../.github/workflows/' + name + '.yml', import.meta.url), 'utf8'));
  const { jobs } = workflow('ci');
  assert.equal(jobs.checks.if, "needs.scope.outputs.scope == 'full' || needs.scope.outputs.scope == 'affected'");
  assert.ok(jobs.checks.steps.some(step => step.run?.includes('pnpm style:check')));
  assert.ok(jobs.website.steps.some(step => step.run === 'node scripts/source-style.mjs'
    && step.if === "needs.scope.outputs.scope == 'website'"));
  assert.ok(jobs.tests.steps.every(step => !/--coverage|test:coverage/u.test(step.run ?? '')));
  const manual = workflow('coverage');
  assert.deepEqual(Object.keys(manual.on), ['workflow_dispatch']);
  assert.deepEqual(manual.permissions, { contents: 'read' });
  assert.deepEqual(manual.jobs.coverage.steps.filter(step => step.run).map(step => step.run),
    ['pnpm test:coverage', 'node scripts/check-coverage.mjs --silver']);
});

const results = ({ scope = 'full', website = 'false', websiteDocs = 'false' } = {}) => ({
  scope: { result: 'success', outputs: { scope, website, website_docs: websiteDocs } },
  website: { result: website === 'true' ? 'success' : 'skipped' },
  ...Object.fromEntries(QUALIFICATION_LANES.map(lane => [lane, { result: scope === 'full' ? 'success' : 'skipped' }])),
});
test('the gate covers every qualification job group in the workflow', () => {
  const source = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const [triggers, jobs] = source.split(/^jobs:\s*$/mu);
  assert.doesNotMatch(triggers, /^\s+paths(?:-ignore)?:/mu);
  const ids = [...jobs.matchAll(/^  ([a-z][a-z0-9_-]*):\s*$/gmu)].map(match => match[1]);
  const expected = ['scope', 'website', ...QUALIFICATION_LANES].sort();
  assert.deepEqual(ids.filter(id => id !== 'qualification').sort(), expected);
  for (const lane of QUALIFICATION_LANES) {
    const block = jobs.split(new RegExp(`^  ${lane}:$`, 'mu'))[1].split(/^  [a-z][a-z0-9_-]*:$/mu)[0];
    assert.match(block, /^    needs: scope$/mu);
    const full = "needs.scope.outputs.scope == 'full'";
    const affected = "needs.scope.outputs.scope == 'affected'";
    const condition = ['checks', 'tests'].includes(lane) ? full + ' || ' + affected
      : lane === 'postgres' ? full + ' || (' + affected + " && needs.scope.outputs.services == 'true')" : full;
    assert.equal(block.match(/^    if: (.+)$/mu)[1], condition);
  }
  const website = jobs.split(/^  website:$/mu)[1].split(/^  [a-z][a-z0-9_-]*:$/mu)[0];
  assert.match(website, /^    if: needs\.scope\.outputs\.website == 'true'$/mu);
  assert.match(website, /uses: \.\/\.github\/actions\/check-site/u);
  assert.match(website, /run: node scripts\/secret-scan\.mjs/u);
  assert.match(website, /if: needs\.scope\.outputs\.scope == 'website' && needs\.scope\.outputs\.website_docs == 'true'\s+run: pnpm install --frozen-lockfile --ignore-scripts/u);
  assert.match(website, /if: needs\.scope\.outputs\.scope == 'website' && needs\.scope\.outputs\.website_docs == 'true'\s+run: pnpm build && pnpm docs:check/u);
  const gate = jobs.split(/^  qualification:\s*$/mu)[1];
  assert.match(gate, /^    name: Qualification gate$/mu);
  assert.match(gate, /if: \$\{\{ always\(\) \}\}/u);
  const dependencies = gate.match(/needs: \[([^\]]+)\]/u)[1].split(',').map(lane => lane.trim());
  assert.deepEqual(dependencies.sort(), expected);
});

test('targeted and full runs retain the security commands, archive verification and service checks', () => {
  const { jobs } = parse(readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));
  const commands = (job, condition) => jobs[job].steps.filter(step => step.if === condition).map(step => step.run);
  for (const command of ['node scripts/secret-scan.mjs', 'pnpm audit:production', 'node scripts/sbom.mjs',
    'pnpm typecheck', 'pnpm api:report', 'pnpm docs:check']) {
    assert(commands('checks').includes('node scripts/ci-step.mjs -- ' + command), command);
  }
  const affected = "needs.scope.outputs.scope == 'affected'";
  assert(commands('checks', affected).includes('node scripts/ci-step.mjs -- pnpm release:artifacts'));
  assert(commands('consumers').includes('node scripts/ci-step.mjs -- pnpm release:artifacts'));
  assert(commands('postgres', affected).includes('node scripts/ci-parallel.mjs services'));
  assert(commands('postgres', "needs.scope.outputs.scope == 'full'").includes(
    'node scripts/ci-step.mjs --timeout-minutes 30 -- pnpm test:integration --reporter=verbose --shard=${{ matrix.shard }}/2'));
  assert(commands('postgres', 'matrix.shard == 1').includes('node scripts/ci-step.mjs -- pnpm test:consumer:storage'));
  assert.equal(jobs.tests.env.MAYURA_AFFECTED, '${{ needs.scope.outputs.affected }}');
  assert.equal(jobs.postgres.steps.find(step => step.if === affected).env.MAYURA_AFFECTED, jobs.tests.env.MAYURA_AFFECTED);
});

test('full qualification requires every framework lane and any triggered website checks', () => {
  assert.equal(assertQualification(results()), 'full');
  assert.equal(assertQualification(results({ website: 'true', websiteDocs: 'true' })), 'full');
  for (const lane of QUALIFICATION_LANES) {
    for (const result of ['failure', 'cancelled', 'skipped', undefined]) {
      const needs = results(); needs[lane].result = result;
      assert.throws(() => assertQualification(needs), /must report success/u);
    }
    const needs = results(); delete needs[lane];
    assert.throws(() => assertQualification(needs));
  }
  const needs = results({ website: 'true' });
  needs.website.result = 'skipped';
  assert.throws(() => assertQualification(needs), /Website checks must report success/u);
});

test('website qualification requires a successful website job and explicitly skipped framework lanes', () => {
  const website = () => results({ scope: 'website', website: 'true' });
  assert.equal(assertQualification(website()), 'website');
  assert.equal(assertQualification(results({ scope: 'website', website: 'true', websiteDocs: 'true' })), 'website');
  for (const result of ['skipped', 'failure', 'cancelled', undefined]) {
    const needs = website(); needs.website.result = result;
    assert.throws(() => assertQualification(needs), /Website checks must report success/u);
  }
  for (const result of ['success', 'failure', 'cancelled', undefined]) {
    const needs = website(); needs.tests.result = result;
    assert.throws(() => assertQualification(needs), /must report skipped/u);
  }
});

test('affected qualification requires shared checks, tests, and exactly the applicable services and site', () => {
  for (const seed of ['provider-openai', 'storage-mongodb', 'ui']) {
    const storage = seed === 'storage-mongodb';
    const needs = results({ scope: 'affected', website: String(seed === 'ui') });
    Object.assign(needs.scope.outputs, { affected: seed, services: String(storage) });
    needs.checks.result = 'success';
    needs.tests.result = 'success';
    if (storage) needs.postgres.result = 'success';
    assert.equal(assertQualification(needs), 'affected');
    for (const lane of ['website', ...QUALIFICATION_LANES]) {
      for (const result of ['failure', 'cancelled', 'skipped', 'success', undefined]) {
        if (needs[lane].result !== result) assert.throws(() => assertQualification({ ...needs, [lane]: { result } }));
      }
    }
    for (const change of [{ services: undefined }, { services: String(!storage) }, { affected: '../../' },
      { affected: '' }, { scope: 'full' }]) {
      const bad = structuredClone(needs);
      Object.assign(bad.scope.outputs, change);
      assert.throws(() => assertQualification(bad));
    }
    if (seed === 'ui') {
      needs.website.result = 'skipped';
      needs.scope.outputs.website = 'false';
      assert.throws(() => assertQualification(needs));
    }
  }
});

test('qualification fails closed on missing jobs or an invalid scope decision', () => {
  for (const needs of [null, [], {}, { ...results(), unexpected: { result: 'success' } }]) {
    assert.throws(() => assertQualification(needs));
  }
  for (const result of ['failure', 'cancelled', 'skipped', undefined]) {
    const needs = results(); needs.scope.result = result;
    assert.throws(() => assertQualification(needs), /detection did not succeed/u);
  }
  for (const needs of [results({ scope: 'unknown' }), results({ scope: 'website' }), results({ websiteDocs: 'true' })]) {
    assert.throws(() => assertQualification(needs), /Invalid change scope outputs/u);
  }
  const needs = results(); delete needs.scope.outputs.website_docs;
  assert.throws(() => assertQualification(needs), /Invalid change scope outputs/u);
});

test('the gate command exits unsuccessfully for bad input and does not reveal outputs', () => {
  for (const needs of ['PRIVATE_INVALID_JSON', JSON.stringify({ ...results(), tests: { result: 'failure', outputs: { private: 'PRIVATE_OUTPUT' } } })]) {
    const result = spawnSync(process.execPath, ['scripts/ci-qualification.mjs'], {
      encoding: 'utf8', windowsHide: true, env: { ...process.env, MAYURA_QUALIFICATION_NEEDS: needs },
    });
    assert.equal(result.status, 1);
    assert(!`${result.stdout}${result.stderr}`.includes('PRIVATE_'));
  }
  const result = spawnSync(process.execPath, ['scripts/ci-qualification.mjs'], {
    encoding: 'utf8', windowsHide: true, env: { ...process.env, MAYURA_QUALIFICATION_NEEDS: JSON.stringify(results()) },
  });
  assert.equal(result.status, 0);
});
