import { expect, it, vi } from 'vitest';

import { MonitorJournal } from '../../src/monitor/journal.js';
import { openDatabase } from '../../src/storage/db.js';
import { importLegacyCli } from '../../src/tooling/postgresCliMigration.js';

it('plans an atomic legacy CLI import and refuses to discard a notification ledger', async () => {
  const db = openDatabase(':memory:');
  try {
    db.prepare('INSERT INTO urls(id,url) VALUES(?,?)').run(8, 'https://example.test/fixture');
    db.prepare(
      'INSERT INTO watch_targets(id,url_id,css_path,compare_mode,last_content) VALUES(?,?,?,?,?)'
    ).run(41, 8, 'main', 'innerText', 'α original');
    const execute = vi.fn((sql: string) => Promise.resolve(sql));
    await expect(importLegacyCli(db, 'monitor_cli_fixture', execute)).resolves.toEqual({
      urls: 1,
      watch_targets: 1,
      login_checks: 0
    });
    const sql = execute.mock.lastCall?.[0] ?? '';
    expect(sql).toMatch(/^BEGIN;[\s\S]*COMMIT;$/u);
    expect(sql).toContain('CLI destination already exists');
    expect(sql).toContain('setval(pg_get_serial_sequence');
    expect(sql).toContain(Buffer.from('α original').toString('hex'));
    new MonitorJournal(db);
    await expect(importLegacyCli(db, 'monitor_cli_fixture', execute)).rejects.toThrow(
      'notification ledger'
    );
    expect(execute).toHaveBeenCalledTimes(1);
    db.prepare('INSERT INTO monitor_checks VALUES(?,?,?,?,?,?,?)').run(
      8,
      'key',
      'a',
      'b',
      1,
      200,
      '{}'
    );
    await expect(importLegacyCli(db, 'monitor_cli_fixture', execute, true)).resolves.toMatchObject({
      monitor_checks: 1
    });
    expect(execute.mock.lastCall?.[0]).toContain('Imported check history differs');
    db.exec("INSERT INTO monitor_events VALUES('event','key','b','content','{}')");
    await expect(importLegacyCli(db, 'monitor_cli_fixture', execute, true)).rejects.toThrow(
      'nonempty'
    );
    expect(execute).toHaveBeenCalledTimes(2);
  } finally {
    db.close();
  }
});

it.each([
  ['ALTER TABLE urls ADD COLUMN extra TEXT', 'table structure'],
  ['ALTER TABLE urls RENAME COLUMN tags TO other', 'table structure'],
  ["INSERT INTO urls(url) VALUES (x'ABCD')", 'column value'],
  ['CREATE TABLE monitor_unknown(id INTEGER)', 'Unsupported'],
  ["INSERT INTO monitor_checks VALUES(1,'x','a','b',1,200,x'FF')", 'column value']
])(
  'rejects incompatible history before touching the destination: %s',
  async (statement, reason) => {
    const db = openDatabase(':memory:');
    const execute = vi.fn(() => Promise.resolve(''));
    try {
      new MonitorJournal(db);
      db.exec(statement);
      await expect(importLegacyCli(db, 'monitor_cli_test', execute, true)).rejects.toThrow(reason);
      expect(execute).not.toHaveBeenCalled();
      expect(db.inTransaction).toBe(false);
    } finally {
      db.close();
    }
  }
);
