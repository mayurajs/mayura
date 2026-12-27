// Two independent streams per runner. The job owns a single checkout, frozen install
// and build. Each command still runs through ci-step with its own failure annotation.
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { affectedPlan } from './ci-affected.mjs';

/** Only fixed command plans may reach the Windows pnpm shim. */
export function plan(args, seed = process.env.MAYURA_AFFECTED) {
  if (args.length === 1 && ['affected', 'services'].includes(args[0])) {
    const { tests, services } = affectedPlan(seed);
    if (args[0] === 'services') {
      if (!services.length) throw new Error('Expected affected integration tests.');
      return [[['--timeout-minutes', '30', '--', 'pnpm', 'test:integration', '--reporter=verbose', ...services]]];
    }
    return [
      [['--timeout-minutes', '40', '--', 'pnpm', 'test', ...tests]],
      [['--timeout-minutes', '35', '--', 'pnpm', 'test:bundle', '--affected', seed]],
    ];
  }
  if (args.length === 1 && args[0] === 'consumers') {
    return [['test:consumer', 'test:consumer:optional', 'test:consumer:storage'], ['test:templates']]
      .map(stream => stream.map(command => ['--', 'pnpm', command]));
  }
  if (args.length === 1 && ['1/2', '2/2'].includes(args[0])) {
    return [
      [['--timeout-minutes', '40', '--', 'pnpm', 'test', '--shard=' + args[0]]],
      [['--timeout-minutes', '35', '--', 'pnpm', 'test:bundle', '--shard', args[0]]],
    ];
  }
  throw new Error('Expected consumers, affected, services, 1/2 or 2/2.');
}

function execute(args) {
  return new Promise((accept, reject) => {
    const child = spawn(process.execPath, ['scripts/ci-step.mjs', ...args], { stdio: 'inherit', windowsHide: true });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0 && !signal) accept();
      else reject(new Error('ci-step exited with ' + (signal ?? code)));
    });
  });
}

/** Drain both streams even if one fails. Never let the last child mask an earlier failure. */
export async function runParallel(args, run = execute, report = console.log) {
  const outcomes = await Promise.allSettled(plan(args).map(async stream => {
    for (const command of stream) {
      const label = command.slice(command.indexOf('--') + 1).join(' ');
      const start = performance.now();
      let status = 'failed';
      try {
        await run(command);
        status = 'passed';
      } finally {
        report(label + ' ' + status + ' in ' + ((performance.now() - start) / 1000).toFixed(1) + 's');
      }
    }
  }));
  const failures = outcomes.filter(result => result.status === 'rejected');
  if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'Parallel qualification failed.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runParallel(process.argv.slice(2), undefined, line => {
    console.log(line);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, '- ' + line + '\n');
  });
  // Starter builds write into the checkout. Run them only after both read-only streams finish.
  if (process.argv[2] === 'affected') {
    for (const starter of affectedPlan(process.env.MAYURA_AFFECTED).starters) {
      await execute(['--', 'pnpm', 'test:starters', '--only', starter]);
    }
  }
}
