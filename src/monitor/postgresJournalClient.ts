import { execFile } from 'node:child_process';

import type { JournalSql } from './postgresJournalSql.js';
import type { HistoryConnection } from './runtimeTypes.js';

/** Use native libpq authentication (including pgpass); keep statements and
 * database errors out of command lines and operational logs. */
export function postgresJournalClient(connection: HistoryConnection, readOnly = false): JournalSql {
  const args = [
    '-X',
    '-w',
    '-h',
    connection.host,
    '-p',
    String(connection.port),
    '-U',
    connection.user,
    '-d',
    connection.database,
    '-v',
    'ON_ERROR_STOP=1',
    '-v',
    'VERBOSITY=sqlstate',
    '-qAt',
    '-f',
    '-'
  ];
  return (sql) =>
    new Promise<string>((resolve, reject) => {
      const start = performance.now();
      const processHandle = execFile(
        connection.psqlPath,
        args,
        {
          encoding: 'utf8',
          timeout: 20_000,
          // A single frozen digest can exceed 16 MiB after inline screenshots
          // are base64 encoded and the claim wraps the payload in JSON.
          maxBuffer: 64 * 1024 * 1024,
          windowsHide: true,
          env: {
            ...process.env,
            ...(readOnly && {
              PGOPTIONS: `${process.env.PGOPTIONS ?? ''} -c default_transaction_read_only=on`.trim()
            }),
            PGCLIENTENCODING: 'UTF8',
            PGCONNECT_TIMEOUT: String(connection.connectTimeoutSeconds ?? 5)
          }
        },
        (error, stdout, stderr) => {
          if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
            reject(new Error('PostgreSQL journal result exceeded the client buffer limit'));
          else if (error) {
            const state = /(?:ERROR|FATAL|PANIC):\s+([A-Z0-9]{5})\b/u.exec(stderr)?.[1];
            const kind = error.killed ? 'timeout or killed' : 'exit ' + String(error.code);
            const operation =
              /^\s*(SELECT|WITH|INSERT|UPDATE|DELETE|BEGIN|CREATE|GRANT|TRUNCATE)\b/iu
                .exec(sql)?.[1]
                ?.toUpperCase() ?? 'other';
            const elapsed = Math.round(performance.now() - start);
            reject(
              new Error(
                `PostgreSQL journal statement failed (${operation}, ${kind}, SQLSTATE ${state ?? 'unknown'}, ${elapsed}ms, ${Buffer.byteLength(stdout)} bytes)`
              )
            );
          } else resolve(stdout);
        }
      );
      processHandle.stdin?.on('error', () => {
        reject(new Error('Could not send PostgreSQL journal statement'));
      });
      processHandle.stdin?.end(sql);
    });
}
