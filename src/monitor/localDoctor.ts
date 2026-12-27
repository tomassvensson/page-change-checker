import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, statfsSync } from 'node:fs';
import { join } from 'node:path';

import { chromium } from 'playwright';

import type { MonitorSettings } from './config.js';
import { runDoctor, type DoctorProbe } from './doctor.js';
import { atomicWrite } from './journal.js';
import { windowsPowerShell } from './platform.js';
import { postgresJournalClient } from './postgresJournalClient.js';
import type { JournalSql } from './postgresJournalSql.js';
import type { HistoryConnection } from './runtimeTypes.js';
import { monitorTransport } from './smtp.js';

// No server filesystem settings or elevated monitoring privileges are needed.
export async function verifyNativePostgres(query: JournalSql) {
  const result = await query(
    "SELECT current_setting('server_version_num') || '|' || host(inet_server_addr()) || '|' || version();"
  );
  const [version, host, build] = result.trim().split('|');
  if (
    !/^18\d{4}$/u.test(version) ||
    !['127.0.0.1', '::1'].includes(host) ||
    !/^PostgreSQL 18\.\d+ on [\w-]+-windows\b/iu.test(build)
  )
    throw new Error('Expected native Windows PostgreSQL 18 on loopback');
}

export function localDoctor(
  monitorDir: string,
  settings: MonitorSettings,
  connection: HistoryConnection | null,
  readWindowsCredential: (
    file: string | undefined,
    message: string
  ) => { user: string; password: string }
) {
  const probes: DoctorProbe[] = [
    {
      name: 'compiled-runtime-and-storage',
      check: () => {
        const path = join(monitorDir, '.doctor-' + process.pid + '.json');
        try {
          atomicWrite(path, '{}');
          if (readFileSync(path, 'utf8') !== '{}') throw new Error('Storage readback failed');
          const disk = statfsSync(monitorDir);
          if (disk.bavail * disk.bsize < 512 * 1024 * 1024) throw new Error('Low disk space');
          return 'Runtime loaded, storage read-write and disk free-space checked';
        } finally {
          rmSync(path, { force: true });
        }
      }
    },
    {
      name: 'browser-launch',
      check: async () => {
        const browser = await chromium.launch({ headless: true });
        await browser.close();
        return 'Bundled Chromium launches';
      }
    },
    {
      name: 'windows-scheduled-tasks',
      check: () => {
        const value = execFileSync(
          windowsPowerShell(),
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            "(Get-ScheduledTask -TaskName 'PageChangeChecker-PrivateMonitor','PageChangeChecker-PrivateMonitorHealth' -ErrorAction Stop | Where-Object State -eq 'Running' | Measure-Object).Count"
          ],
          { encoding: 'utf8', windowsHide: true, timeout: 10000 }
        );
        if (value.trim() !== '2') throw new Error('Tasks not both running');
        return 'Both scheduled tasks are running';
      }
    }
  ];
  for (const credentialFile of new Set(
    settings.targets.map((t) => t.autoLogin?.credentialFile).filter(Boolean)
  ))
    probes.push({
      name: 'login-credential-read',
      check: () => {
        const credential = readWindowsCredential(credentialFile, 'Credential unreadable');
        if (!credential.user || !credential.password) throw new Error('Incomplete credential');
        return 'Encrypted login credential readable by this Windows user';
      }
    });
  if (settings.dailyEmail?.enabled)
    probes.push({
      name: 'smtp-starttls-authentication',
      check: async () => {
        const email = settings.dailyEmail;
        if (!email) throw new Error('Email configuration unavailable');
        const credential = readWindowsCredential(
          email.smtp.credentialFile,
          'SMTP credential unreadable'
        );
        const transport = monitorTransport(email.smtp, credential);
        try {
          await transport.verify();
          return 'TLS and SMTP authentication succeeded; no message sent';
        } finally {
          transport.close();
        }
      }
    });
  if (connection)
    probes.push({
      name: 'native-postgresql-client-and-server',
      check: async () => {
        const client = execFileSync(connection.psqlPath, ['--version'], {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 10000
        });
        if (!/psql.*18\./i.test(client)) throw new Error('Wrong PostgreSQL client version');
        const query = postgresJournalClient(connection, true);
        await verifyNativePostgres(query);
        return 'Native Windows PostgreSQL 18 client and loopback connection verified';
      }
    });
  return runDoctor(probes);
}
