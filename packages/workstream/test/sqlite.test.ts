import { workstreamConformance } from './conformance.js';
import { humanWorkStreamConformance } from './human-conformance.js';
import { timerWorkStreamConformance } from './timer-conformance.js';
import { webhookConformance } from './webhook-conformance.js';
import { sqliteFixture } from './fixtures.js';

// Allow for disk contention on shared Windows runners while keeping all 256
// individual commits in the retention test.
workstreamConformance('SQLite', sqliteFixture, 60_000);
humanWorkStreamConformance('SQLite', sqliteFixture);
timerWorkStreamConformance('SQLite', sqliteFixture);
webhookConformance('SQLite', sqliteFixture);
