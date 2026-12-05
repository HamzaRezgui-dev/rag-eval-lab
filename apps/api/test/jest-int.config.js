// Integration tests: the real app against a migrated Postgres with the ci fixture
// ingested, as the api_ro role (PGHOST, PGDATABASE, PGUSER, PGPASSWORD from the env).
// Skipped when PGHOST is not set. Run with `make test-api-int`.
process.env.LOG_LEVEL = 'silent';
module.exports = {
  testEnvironment: 'node',
  rootDir: '..',
  testRegex: 'test/integration/.*\\.int-spec\\.ts$',
  transform: { '^.+\\.ts$': 'ts-jest' },
  moduleFileExtensions: ['ts', 'js', 'json'],
};
