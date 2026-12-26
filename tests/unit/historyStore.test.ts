import { expect, it } from 'vitest';

import { initializeHistory, storeProgress } from '../../src/monitor/historyStore.js';

it('isolates schema initialization and repeats only the idempotent data write after a lost receipt', async () => {
  const sql: string[] = [];
  const execute = (statement: string) => {
    sql.push(statement);
    return Promise.resolve('["activated"]');
  };
  await initializeHistory(execute);
  expect(sql.shift()).toMatch(/^BEGIN;[\s\S]*ALTER TABLE[\s\S]*COMMIT;$/u);
  const sample = {
    profile: 'fixture',
    label: 'Example',
    observedAt: '2026-01-01T10:00:00Z',
    valueA: 3,
    valueB: 1,
    status: 'unchanged'
  };
  const rewrite = (text: string) => text.replaceAll('metric_progress', 'example_progress');
  for (let attempt = 0; attempt < 2; attempt++)
    expect(await storeProgress(execute, sample, rewrite)).toEqual(['activated']);
  expect(sql).toHaveLength(4);
  expect(sql[0]).toBe(sql[2]);
  expect(sql.join(' ')).not.toMatch(/alter table|create table|drop constraint|metric_progress/iu);
  expect(sql[1]).toContain('example_progress_events');
  await expect(storeProgress(() => Promise.resolve('invalid'), sample)).rejects.toThrow();
});
