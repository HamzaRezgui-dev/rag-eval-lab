// Fails unless a Jest --json result file has passing tests and no failed, skipped or todo
// tests. The api integration suites skip themselves when their env is missing (PGHOST,
// SEED_PGUSER); in CI a skip means the step was misconfigured, not that all is well.
// Usage: node .github/scripts/jest-no-skips.mjs <results.json>
import { readFileSync } from 'node:fs';

const r = JSON.parse(readFileSync(process.argv[2], 'utf8'));
console.log(
  `jest: ${r.numTotalTests} tests, ${r.numPassedTests} passed, ${r.numFailedTests} failed, ` +
    `${r.numPendingTests} skipped, ${r.numTodoTests} todo`,
);
if (r.numFailedTests || r.numPendingTests || r.numTodoTests || !r.numPassedTests) {
  console.log('::error title=jest::failed or skipped tests (is SEED_PGUSER set?)');
  process.exit(1);
}
