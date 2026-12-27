import { relative } from 'node:path';
import { BaseSequencer, type TestSpecification } from 'vitest/node';

// Rounded seconds from Actions run 51941664714. Average the two Windows/Linux local
// samples per file (15s+), or the two service-backed verbose test totals (10s+).
// These are scheduling hints only. Never derive the test inventory from this table
// or from a runner's local cache, which could differ between shards.
const local: Readonly<Record<string, number>> = {
  'extensions/storage-d1/test/d1.integration.test.ts': 515,
  'extensions/storage-libsql/test/local.test.ts': 420,
  'packages/storage/test/durable-budget.sqlite.test.ts': 168,
  'packages/workflows/test/node-limits.sqlite.test.ts': 136,
  'packages/workflows/test/children-process-recovery.test.ts': 103,
  'packages/workflows/test/graph.sqlite.test.ts': 86,
  'packages/workflows/test/scheduled.sqlite.test.ts': 80,
  'packages/client/test/client.test.ts': 37,
  'packages/storage/test/scheduler.sqlite.test.ts': 37,
  'packages/storage-sql/test/durable-budget-state.test.ts': 31,
  'packages/storage-sql/test/document-memory.test.ts': 26,
  'extensions/deploy-azure/test/azure.test.ts': 25,
  'packages/storage/test/scheduled-bounds.sqlite.test.ts': 25,
  'packages/keys/test/conformance.test.ts': 22,
  'packages/workflows/test/migration-runtime-properties.sqlite.test.ts': 22,
  'packages/cli/test/terminal.test.ts': 21,
  'packages/code-mode-workflows/test/durable-code-workflow.test.ts': 21,
  'extensions/deploy-digitalocean/test/digitalocean.test.ts': 20,
  'packages/storage/test/execution-waits.sqlite.test.ts': 19,
  'packages/consumer-tests/test/npm-trusted-publishing.test.ts': 18,
  'packages/workstream/test/sqlite.test.ts': 17,
};

const services: Readonly<Record<string, number>> = {
  'extensions/storage-dynamodb/test/dynamodb.integration.test.ts': 670,
  'extensions/storage-mongodb/test/mongo.integration.test.ts': 495,
  'extensions/storage-mysql/test/mysql.integration.test.ts': 413,
  'extensions/storage-d1/test/d1.integration.test.ts': 346,
  'extensions/storage-libsql/test/remote.integration.test.ts': 170,
  'packages/storage/test/durable-budget.postgres.integration.test.ts': 113,
  'packages/workflows/test/graph.postgres.integration.test.ts': 60,
  'packages/workflows/test/scheduled.postgres.integration.test.ts': 40,
  'packages/storage/test/scheduled-bounds.postgres.integration.test.ts': 27,
  'packages/storage/test/scheduler-review.integration.test.ts': 17,
  'packages/storage/test/scheduler.postgres.integration.test.ts': 14,
  'packages/ag-ui/test/server.integration.test.ts': 12,
  'packages/storage/test/execution-waits.postgres.integration.test.ts': 11,
  'packages/keys/test/conformance.postgres.integration.test.ts': 11,
  'packages/workflows/test/graph-discovery.postgres.integration.test.ts': 10,
};

/** Greedy longest-first scheduling keeps expensive conformance suites on different runners. */
export class CiSequencer extends BaseSequencer {
  private weights = local;

  private rank(files: TestSpecification[]) {
    return files.map(file => {
      const path = relative(this.ctx.config.root, file.moduleId).replaceAll('\\', '/');
      return { file, key: file.project.name + ':' + path, cost: this.weights[path] ?? 1 };
    }).sort((a, b) => b.cost - a.cost || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }

  override async shard(files: TestSpecification[]) {
    const shard = this.ctx.config.shard;
    if (!shard) return files;
    this.weights = files.every(file => file.project.name === 'integration') ? services : local;
    // An explicitly allowed empty shard needs no allocation, even for a large count.
    if (shard.index > files.length) return [];
    const loads = Array<number>(Math.min(files.length, shard.count)).fill(0);
    const selected: TestSpecification[] = [];
    for (const { file, cost } of this.rank(files)) {
      const target = loads.reduce((best, value, index) => value < loads[best]! ? index : best, 0);
      loads[target] = loads[target]! + cost;
      if (target + 1 === shard.index) selected.push(file);
    }
    return selected;
  }

  override async sort(files: TestSpecification[]) {
    // Fill the second worker with short suites while the first runs the long pole.
    return this.ctx.config.shard ? this.rank(files).map(item => item.file) : super.sort(files);
  }
}
