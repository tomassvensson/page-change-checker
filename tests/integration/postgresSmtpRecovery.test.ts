import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

import Database from 'better-sqlite3';
import { expect, it } from 'vitest';

import { drainOutbox } from '../../src/monitor/delivery.js';
import { MonitorJournal } from '../../src/monitor/journal.js';
import { PostgresOutbox } from '../../src/monitor/postgresOutbox.js';
import { monitorTransport, sendQueuedMail } from '../../src/monitor/smtp.js';
import { planJournalImport } from '../../src/tooling/postgresJournalMigration.js';
import { runtimeClient, testClient } from '../fixtures/postgresWorker.js';
import { smtpSink } from '../fixtures/smtpSink.js';

const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();

async function createFixture(schema: string) {
  const db = new Database(':memory:');
  try {
    new MonitorJournal(db);
    await testClient()([...planJournalImport(db, schema, true).statements()].join(''));
  } finally {
    db.close();
  }
}

async function verifyPermissions(schema: string) {
  const role = process.env.PCC_TEST_RUNTIME;
  if (!role) return; // Only the disposable service provisions a separate login.
  if (role !== 'fixture_runtime') throw Error('Unexpected CI role');
  await testClient()(`BEGIN;
 GRANT USAGE ON SCHEMA ${schema} TO fixture_runtime;
 GRANT SELECT ON ALL TABLES IN SCHEMA ${schema} TO fixture_runtime;
 GRANT USAGE ON ALL SEQUENCES IN SCHEMA ${schema} TO fixture_runtime;
 GRANT INSERT ON ${schema}.monitor_checks,${schema}.monitor_delivery TO fixture_runtime;
 GRANT INSERT ON ${schema}.monitor_outbox TO fixture_runtime;
 GRANT UPDATE (attempts, owner, lease_until, state, failure_class, next_attempt, delivered, payload)
   ON ${schema}.monitor_outbox TO fixture_runtime;
 COMMIT;`);
  const sql = runtimeClient();
  expect(
    (
      await sql(
        `SELECT current_user,rolsuper,rolcreatedb,rolcreaterole,rolbypassrls FROM pg_roles WHERE rolname=current_user`
      )
    ).trim()
  ).toBe('fixture_runtime|f|f|f|f');
  const ledger = schema + '.monitor_checks';
  await sql(
    `INSERT INTO ${ledger}(target,started,ended,validated,record) VALUES ('fixture','start','end',1,'{}');`
  );
  for (const statement of [
    `DELETE FROM ${ledger}`,
    `UPDATE ${ledger} SET validated=0`,
    `TRUNCATE ${ledger}`,
    `CREATE TABLE ${schema}.extra(id integer)`,
    `UPDATE ${schema}.monitor_outbox SET id=id WHERE false`,
    `UPDATE ${schema}.monitor_outbox SET recipient=recipient WHERE false`,
    `DELETE FROM ${schema}.monitor_outbox`
  ]) {
    await expect(sql(statement + ';')).rejects.toThrow('SQLSTATE 42501');
  }
  expect((await sql(`SELECT count(*) FROM ${ledger} WHERE validated=1`)).trim()).toBe('1');
}

it(
  'recovers a crashed claim and delivers a large digest once over authenticated STARTTLS',
  { skip: !process.env.PCC_TEST_PSQL, timeout: 120000 },
  async () => {
    const schema = 'monitor_cutover_' + randomUUID().replaceAll('-', '');
    await createFixture(schema);
    try {
      await verifyPermissions(schema);
      const sink = await smtpSink();
      try {
        const queue = () => new PostgresOutbox(schema, runtimeClient());
        const recipient = 'fixture@example.test';
        const content = Buffer.alloc(13 * 1024 * 1024, 65).toString('base64');
        await queue().enqueue(
          'digest',
          {
            recipient,
            subject: 'Synthetic digest',
            text: 'Report',
            html: '<p>Report</p>',
            attachments: [
              {
                filename: 'large.bin',
                cid: 'fixture',
                contentType: 'application/octet-stream',
                content
              }
            ]
          },
          at(0)
        );
        const worker = spawnSync(
          process.execPath,
          ['--import', 'tsx', 'tests/fixtures/postgresWorker.ts', schema, at(0)],
          { windowsHide: true, timeout: 30000, encoding: 'utf8' }
        );
        expect(worker.status, worker.stderr).toBe(23);
        expect(await queue().claim('early', at(0))).toBeNull();
        const deliver = async (seconds: number) => {
          const transport = monitorTransport(sink.smtp, sink.credential);
          try {
            return await drainOutbox(
              queue(),
              (message) =>
                sendQueuedMail(
                  message,
                  () => transport,
                  [recipient],
                  { name: 'Fixture', address: 'sender@example.test' },
                  'example.test'
                ),
              { now: () => at(seconds) }
            );
          } finally {
            transport.close();
          }
        };
        const first = await deliver(2);
        expect(first.deferred, first.errors.join(';')).toBe(1);
        expect(sink.accepted).toHaveLength(0);
        expect((await deliver(3)).sent).toBe(0);
        const retry = await deliver(300);
        expect(retry.sent, retry.errors.join(';')).toBe(1);
        expect((await deliver(600)).sent).toBe(0);
        expect(sink.accepted).toHaveLength(1);
        const raw = sink.accepted[0];
        const part = raw.split('Content-Type: application/octet-stream')[1];
        const decoded = part?.split('\r\n\r\n')[1]?.split('\r\n--')[0]?.replaceAll('\r\n', '');
        expect(decoded === content).toBe(true);
        expect(
          (await runtimeClient()('SELECT state,attempts FROM ' + schema + '.monitor_outbox')).trim()
        ).toBe('delivered|3');
        const archive = (id: string, payload: string) => {
          expect(id).toBe('digest');
          expect(payload.includes(content)).toBe(true);
          return 'verified.fixture';
        };
        expect(await queue().archiveDelivered(at(900), archive, 4)).toBe(1);
        expect(await queue().archiveDelivered(at(900), archive, 4)).toBe(0);
      } finally {
        sink.close();
      }
    } finally {
      await testClient()('DROP SCHEMA ' + schema + ' CASCADE;');
    }
  }
);
