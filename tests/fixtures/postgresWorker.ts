import { postgresJournalClient } from '../../src/monitor/postgresJournalClient.js';
import { PostgresOutbox } from '../../src/monitor/postgresOutbox.js';

export function testClient(user = process.env.PCC_TEST_PGUSER ?? 'postgres') {
  return postgresJournalClient({
    psqlPath: process.env.PCC_TEST_PSQL!,
    host: 'localhost',
    port: Number(process.env.PCC_TEST_PGPORT ?? 5432),
    user,
    database: process.env.PCC_TEST_PGDATABASE ?? 'postgres'
  });
}

export function runtimeClient() {
  return testClient(process.env.PCC_TEST_RUNTIME);
}

// Only the spawned worker is allowed to terminate without acknowledging a lease.
if (import.meta.main) {
  const [schema, at] = process.argv.slice(2);
  if (!/^monitor_cutover_[a-f0-9]{32}$/.test(schema)) throw Error('Invalid fixture namespace');
  const row = await new PostgresOutbox(schema, runtimeClient()).claim('crashed', at, 1000);
  process.exit(row?.id === 'digest' ? 23 : 1);
}
