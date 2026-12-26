import { expect, it } from 'vitest';

import { MonitorJournal } from '../../src/monitor/journal.js';
import { PostgresCheckLedger } from '../../src/monitor/postgresCheckLedger.js';

it('projects only latest markers even with >16 MiB historical payloads', async () => {
  const j = new MonitorJournal(':memory:');
  try {
    const payload = 'x'.repeat(1024 * 1024);
    for (let i = 0; i < 19; i++)
      j.addEvent({
        id: String(i),
        target: 'a',
        kind: i < 18 ? 'progress' : 'content',
        at: String(i).padStart(2, '0'),
        payload
      });
    expect(j.latestEventMarkers('18')).toEqual([{ target: 'a', kind: 'progress', at: '17' }]);
    expect(j.latestEventMarkers('19')).toHaveLength(2);
    expect(j.unprojectedEvents().map((e) => e.id)).toEqual(['18']);
    const ledger = new PostgresCheckLedger('monitor_fixture', (sql) => {
      expect(sql).not.toContain('payload');
      expect(sql).toContain('GROUP BY target,kind');
      return Promise.resolve('[]');
    });
    expect(await ledger.latestEventMarkers('19')).toEqual([]);
  } finally {
    j.close();
  }
});
