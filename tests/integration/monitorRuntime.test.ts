import type * as ChildProcess from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { chromium } from 'playwright';
import { expect, it, vi } from 'vitest';

import { acquireFileLock } from '../../src/core/fileLock.js';
import { MonitorJournal } from '../../src/monitor/journal.js';
import type * as Platform from '../../src/monitor/platform.js';
import { runLocalMonitor } from '../../src/monitor/runtime.js';
import { monitorStateSchema } from '../../src/monitor/runtimeTypes.js';
import { html, startServer } from '../helpers/scraperSecurityScenarios.js';

const stubs = vi.hoisted(() => ({
  sqlFailure: false,
  credentialFailure: false,
  credentialReads: 0,
  sendMail: vi.fn(() =>
    Promise.resolve({ accepted: ['test@example.com'], rejected: [], messageId: 'test' })
  )
}));
vi.mock('nodemailer', () => ({
  default: {
    createTransport: () => ({
      sendMail: stubs.sendMail,
      verify: () => Promise.resolve(true),
      close: () => undefined
    })
  }
}));
vi.mock('../../src/monitor/platform.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Platform>()),
  windowsPowerShell: () => '/synthetic/powershell'
}));
vi.mock('../../src/monitor/postgresJournalClient.js', () => ({
  postgresJournalClient: () => (sql: string) => {
    if (stubs.sqlFailure) throw new Error('Synthetic database unavailable');
    if (sql.includes('server_version_num'))
      return Promise.resolve('180000|::1|PostgreSQL 18.0 on x86_64-windows, compiled by msvc');
    return Promise.resolve(sql.includes('json_agg') ? '["value_a_increased"]' : '');
  }
}));
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof ChildProcess>();
  return {
    ...original,
    execFileSync: vi.fn((file: string, args: string[]) => {
      const command = args.join(' ');
      if (file === 'synthetic-psql') {
        if (command.includes('--version')) return 'psql (PostgreSQL) 18.0';
        throw new Error('History SQL must not be sent on the command line');
      }
      if (command.includes('-CredentialPath')) {
        stubs.credentialReads++;
        if (stubs.credentialFailure) throw new Error('Synthetic credential helper timeout');
        return JSON.stringify({ user: 'test', password: 'synthetic' });
      }
      return command.includes('Measure-Object') ? '2' : 'Running';
    })
  };
});

it(
  'requires a fresh login marker, a valid credential path and the requested content after login',
  { timeout: 60000 },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'login-validation-'));
    const browser = await chromium.launch({ headless: true });
    const launch = vi.spyOn(chromium, 'launch').mockResolvedValue(browser);
    const close = vi.spyOn(browser, 'close').mockResolvedValue(undefined);
    const freshContext = browser.newContext.bind(browser);
    let login = true;
    let after = '<main>Account</main>';
    const form =
      '<b>Login</b><input id="user"><input type="password"><button id="submit" onclick="document.body.innerText=\'Signed in\'">Submit</button><button onclick="this.remove()">Accept all</button>';
    vi.spyOn(browser, 'newContext').mockImplementation(async (options) => {
      const context = await freshContext(options);
      let first = true;
      await context.route('**/*', async (route) => {
        const body = first && login ? form : after;
        first = false;
        await route.fulfill({ contentType: 'text/html', body });
      });
      return context;
    });
    const check = (credentialFile = 'synthetic.xml') => {
      const target = {
        id: 'test',
        label: 'Example',
        url: 'https://example.test/',
        authenticationRequired: true,
        authCheck: { loggedOutTextContains: ['Login'] },
        autoLogin: {
          credentialFile,
          usernameSelector: '#user',
          passwordSelector: 'input[type=password]',
          submitSelector: '#submit',
          maxAttempts: 1,
          timeoutMs: 3000
        },
        rules: [{ id: 'text', kind: 'visibleTextSnapshot', selector: 'main', message: 'Changed' }]
      };
      writeFileSync(
        join(root, 'settings.json'),
        JSON.stringify({
          intervalMinutes: 30,
          headless: true,
          defaultSettleMs: 1,
          requiredElementTimeoutMs: 200,
          targets: [target]
        })
      );
      return runLocalMonitor(root, ['--test-login']);
    };
    try {
      writeFileSync(join(root, 'synthetic.xml'), 'synthetic');
      const reads = stubs.credentialReads;
      await expect(check('../outside.xml')).rejects.toThrow('credential values omitted');
      expect(stubs.credentialReads).toBe(reads);
      await expect(check()).resolves.toBeUndefined();
      expect(stubs.credentialReads).toBe(reads + 1);
      after = '<p>Incomplete</p>';
      await expect(check()).rejects.toThrow('Required element');
      after = form;
      await expect(check()).rejects.toThrow(/login|authentication/i);
      login = false;
      after = '<main>Unknown landing page</main>';
      await expect(check()).rejects.toThrow('logged-out marker');
      expect(close).toHaveBeenCalledTimes(5);
    } finally {
      launch.mockRestore();
      close.mockRestore();
      await browser.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

it('fails closed on invalid commands, missing credentials/configuration and corrupted saved state without opening a browser', async () => {
  const root = mkdtempSync(join(tmpdir(), 'typed-command-errors-'));
  const settings = {
    intervalMinutes: 30,
    headless: true,
    targets: [
      {
        id: 'example',
        label: 'Example',
        url: 'https://example.com',
        rules: [{ id: 'text', kind: 'visibleTextSnapshot', selector: 'main', message: 'Changed' }]
      }
    ]
  };
  const save = () => writeFileSync(join(root, 'settings.json'), JSON.stringify(settings));
  const previousExitCode = process.exitCode;
  const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    save();
    await expect(runLocalMonitor(root, ['--initialize-history'])).rejects.toThrow('disabled');
    await runLocalMonitor(root, ['--deliver-pending']);
    for (const args of [
      ['--dry-run-target', 'unknown'],
      ['--replay-rules'],
      ['--replay-summary-only'],
      ['--replay-target', 'unknown'],
      ['--login']
    ]) {
      await runLocalMonitor(root, args);
      expect(process.exitCode).toBe(1);
      process.exitCode = previousExitCode;
    }
    const proposed = join(root, 'rules.json');
    writeFileSync(
      proposed,
      JSON.stringify([settings.targets[0].rules[0], settings.targets[0].rules[0]])
    );
    await runLocalMonitor(root, ['--replay-rules', proposed]);
    expect(process.exitCode).toBe(1);
    process.exitCode = previousExitCode;
    writeFileSync(proposed, JSON.stringify(settings.targets[0].rules));
    for (const tail of [[], ['unknown']]) {
      await runLocalMonitor(root, ['--replay-rules', proposed, '--replay-target', ...tail]);
      expect(process.exitCode).toBe(1);
      process.exitCode = previousExitCode;
    }
    await expect(runLocalMonitor(root, ['--test-login'])).rejects.toThrow('No automatic');
    await expect(runLocalMonitor(root, ['--send-health-alert', 'Synthetic'])).rejects.toThrow(
      'not configured'
    );
    writeFileSync(join(root, 'state.json'), '{');
    await expect(runLocalMonitor(root, ['--health-snapshot'])).rejects.toThrow('Invalid JSON');
    writeFileSync(join(root, 'settings.json'), '{');
    await expect(runLocalMonitor(root, [])).rejects.toThrow('Invalid JSON');
    writeFileSync(join(root, 'settings.json'), '{}');
    await expect(runLocalMonitor(root, [])).rejects.toThrow('Invalid private settings');
  } finally {
    errorLog.mockRestore();
    process.exitCode = previousExitCode;
    rmSync(root, { recursive: true, force: true });
  }
});

it(
  'keeps history and email delivery durable across failures, recovery and malformed queued messages',
  { timeout: 120000 },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'typed-delivery-'));
    let text = '1200\nValue A\n7\nValue B';
    const server = await startServer((_request, response) =>
      html(response, `<title>Account</title><main style="white-space:pre-line">${text}</main>`)
    );
    const settings = {
      intervalMinutes: 30,
      headless: true,
      navigationTimeoutMs: 2000,
      defaultSettleMs: 1,
      requiredElementTimeoutMs: 1000,
      changeConfirmationWaitMs: 1,
      dailyEmail: {
        enabled: true,
        sendOnNewEvents: true,
        sendAfterHour: 0,
        from: 'sender@example.com',
        to: ['test@example.com'],
        subjectPrefix: 'Synthetic',
        smtp: {
          host: 'smtp.example.com',
          port: 587,
          secure: false,
          credentialFile: 'credential.xml'
        }
      },
      metricHistory: {
        enabled: true,
        host: 'localhost',
        port: 5432,
        database: 'synthetic',
        username: 'test',
        psqlPath: 'synthetic-psql',
        connectTimeoutSeconds: 1,
        activeTargetIds: ['example']
      },
      targets: [
        {
          id: 'example',
          label: 'Example',
          url: server.url,
          progress: { metricALabel: 'Value A', metricBLabel: 'Value B' },
          rules: [{ id: 'text', kind: 'visibleTextSnapshot', selector: 'main', message: 'Changed' }]
        }
      ]
    };
    writeFileSync(join(root, 'credential.xml'), 'synthetic');
    writeFileSync(join(root, 'settings.json'), JSON.stringify(settings));
    try {
      stubs.sendMail.mockClear();
      await runLocalMonitor(root, ['--initialize-history']);
      await runLocalMonitor(root, []);
      expect(stubs.sendMail).toHaveBeenCalled();
      const credentialReads = stubs.credentialReads;
      stubs.credentialFailure = true;
      await runLocalMonitor(root, []);
      expect(stubs.credentialReads).toBe(credentialReads);
      expect(
        monitorStateSchema.parse(JSON.parse(readFileSync(join(root, 'state.json'), 'utf8')))
          .emailErrorFingerprint
      ).toBeNull();
      stubs.credentialFailure = false;
      stubs.sqlFailure = true;
      text = '1250\nValue A\n8\nValue B';
      stubs.sendMail.mockRejectedValueOnce(
        Object.assign(new Error('Synthetic SMTP unavailable'), { code: 'ECONNECTION' })
      );
      await runLocalMonitor(root, []);
      let journal = new MonitorJournal(join(root, 'operations.sqlite'));
      try {
        expect(journal.backlog()).toHaveLength(1);
        expect(journal.queueHealth().pending).toBeGreaterThan(0);
        journal.enqueue('malformed', {});
      } finally {
        journal.close();
      }
      stubs.sqlFailure = false;
      await runLocalMonitor(root, ['--send-daily-email-now']);
      journal = new MonitorJournal(join(root, 'operations.sqlite'));
      try {
        expect(journal.backlog()).toHaveLength(0);
        expect(journal.queueHealth().quarantined).toBe(1);
        expect(
          journal.storageRecords('1970-01-01', '2999-01-01').some((r) => r.outcome === 'committed')
        ).toBe(true);
      } finally {
        journal.close();
      }
      await runLocalMonitor(root, ['--doctor']);
      const report = JSON.parse(readFileSync(join(root, 'reports', 'doctor.json'), 'utf8')) as {
        components: unknown[];
      };
      expect(report.components).toContainEqual(
        expect.objectContaining({ component: 'native-postgresql-client-and-server', ok: true })
      );
      await runLocalMonitor(root, ['--dry-run-target', 'example']);
      await runLocalMonitor(root, ['--send-health-alert', 'Synthetic health warning']);
      const sent = stubs.sendMail.mock.calls.length;
      await runLocalMonitor(root, ['--send-health-alert', 'Synthetic health warning']);
      expect(stubs.sendMail).toHaveBeenCalledTimes(sent);
      expect(readFileSync(join(root, 'reports', 'dry-run.json'), 'utf8')).toContain('replay');
    } finally {
      stubs.sqlFailure = false;
      stubs.credentialFailure = false;
      await server.close();
      // Chromium or antivirus can briefly retain handles after the context closes on Windows.
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }
);

it(
  'runs the typed production runner through baseline, change, invalid-page rejection and read-only commands',
  { timeout: 120000 },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'typed-monitor-'));
    let body = '<title>Account</title><main>Stable account text</main>';
    const server = await startServer((_request, response) => html(response, body));
    const rule = {
      id: 'text',
      kind: 'visibleTextSnapshot',
      selector: 'main',
      normalizeWhitespace: true,
      message: 'Text changed'
    };
    const settings = {
      intervalMinutes: 30,
      headless: true,
      navigationTimeoutMs: 2000,
      defaultSettleMs: 1,
      requiredElementTimeoutMs: 100,
      changeConfirmationWaitMs: 1,
      targets: [
        {
          id: 'example',
          label: 'Example',
          url: server.url,
          rules: [rule],
          httpRetry: { maxAttempts: 1, retryDelayMs: 1 }
        }
      ]
    };
    writeFileSync(join(root, 'settings.json'), JSON.stringify(settings));
    const readState = () =>
      monitorStateSchema.parse(JSON.parse(readFileSync(join(root, 'state.json'), 'utf8')));
    try {
      await runLocalMonitor(root, []);
      expect(readState().targets.example.status).toBe('unchanged');
      body = '<title>Account</title><main>Real new account text</main>';
      await runLocalMonitor(root, []);
      expect(readState().targets.example.status).toBe('alert');
      const before = new MonitorJournal(join(root, 'operations.sqlite'), { readOnly: true });
      const baseline = before.latestBaselines('example');
      expect(baseline.length).toBeGreaterThan(0);
      expect(before.events('1970-01-01', '2999-01-01')).toHaveLength(1);
      before.close();
      body =
        '<body class="neterror"><main>Press space to play DNS_PROBE_FINISHED_NO_INTERNET</main></body>';
      await runLocalMonitor(root, []);
      expect(readState().targets.example.status).not.toBe('alert');
      const after = new MonitorJournal(join(root, 'operations.sqlite'), { readOnly: true });
      try {
        expect(after.latestBaselines('example')).toEqual(baseline);
        expect(after.events('1970-01-01', '2999-01-01')).toHaveLength(1);
        const successful = after.checks('1970-01-01', '2999-01-01').filter((c) => c.validated);
        expect(successful).toHaveLength(2);
        const payload = successful[0].payload as { stages: { stage: string }[] };
        expect(payload.stages.map((s) => s.stage)).toContain('save');
      } finally {
        after.close();
      }
      for (const command of [
        '--health-snapshot',
        '--doctor',
        '--dashboard',
        '--replay',
        '--self-test'
      ])
        await runLocalMonitor(root, [command]);
      const proposed = join(root, 'proposed.json');
      writeFileSync(proposed, JSON.stringify([rule]));
      const notificationPath = join(root, 'notification.json');
      const beforeReplay = readFileSync(notificationPath, 'utf8');
      const activeMonitorLock = acquireFileLock(join(root, 'monitor'));
      try {
        await runLocalMonitor(root, ['--replay-rules', proposed]);
        const detailed = readFileSync(join(root, 'reports', 'rule-replay.json'), 'utf8');
        await runLocalMonitor(root, ['--replay-rules', proposed, '--replay-summary-only']);
        await runLocalMonitor(root, ['--replay-rules', proposed, '--replay-target', 'example']);
        expect(readFileSync(join(root, 'reports', 'rule-replay.json'), 'utf8')).toBe(detailed);
        expect(readFileSync(join(root, 'reports', 'rule-replay-summary.json'), 'utf8')).toContain(
          '"byTargetAndRule"'
        );
      } finally {
        activeMonitorLock.release();
      }
      expect(readFileSync(notificationPath, 'utf8')).toBe(beforeReplay);
      expect(readFileSync(join(root, 'reports', 'doctor.json'), 'utf8')).toContain('components');
      expect(readFileSync(join(root, 'reports', 'rule-replay.json'), 'utf8')).toContain('proposed');
      expect(process.exitCode ?? 0).toBe(0);
      writeFileSync(
        join(root, 'settings.json'),
        JSON.stringify({ ...settings, targets: [{ ...settings.targets[0], enabled: false }] })
      );
      await runLocalMonitor(root, []);
    } finally {
      await server.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);
