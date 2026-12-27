import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, it } from 'vitest';

import { atomicWrite } from '../../src/monitor/journal.js';
import { windowsPowerShell } from '../../src/monitor/platform.js';

it(
  'preserves state during an actual Windows sharing violation and retries after release',
  { skip: process.platform !== 'win32', timeout: 30000 },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'monitor-sharing-'));
    const path = join(root, 'state.json');
    atomicWrite(path, 'old');
    const command = [
      "$ErrorActionPreference='Stop'",
      '$file=[IO.File]::Open($env:FIXTURE_PATH,"Open","Read","Read")',
      "try { [Console]::WriteLine('ready'); [Console]::ReadLine() | Out-Null } finally { $file.Dispose() }"
    ].join('\n');
    const child = spawn(
      windowsPowerShell(),
      ['-NoProfile', '-NonInteractive', '-Command', command],
      {
        windowsHide: true,
        env: { ...process.env, FIXTURE_PATH: path },
        timeout: 15000
      }
    );
    const finished = once(child, 'exit');
    try {
      const ready = await Promise.race([once(child.stdout, 'data'), finished]);
      expect(String(ready[0]).trim()).toBe('ready');
      expect(() => atomicWrite(path, 'blocked')).toThrow(/EPERM|EBUSY|EACCES/);
      expect(readFileSync(path, 'utf8')).toBe('old');
      expect(readdirSync(root)).toEqual(['state.json']);
      let attempts = 0;
      atomicWrite(path, 'recovered', () => {
        // Before the second rename, tell the holder to release its real OS handle.
        if (++attempts === 2) child.stdin.end('release\n');
      });
      expect(attempts).toBeGreaterThan(1);
      expect(readFileSync(path, 'utf8')).toBe('recovered');
    } finally {
      child.stdin.end();
      await finished;
      rmSync(root, { recursive: true, force: true });
    }
  }
);
