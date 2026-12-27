import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { acquireFileLock } from '../../src/core/fileLock.js';

const tempDirectories: string[] = [];

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('acquireFileLock', () => {
  it('prevents concurrent access and permits access after release', () => {
    const resource = tempResource();
    const first = acquireFileLock(resource);
    expect(() => acquireFileLock(resource)).toThrow('Another page-change-checker process');
    first.release();

    const second = acquireFileLock(resource);
    second.release();
  });

  it('leaves stale ownership untouched while another process is reclaiming it', () => {
    const resource = tempResource();
    const path = resource + '.lock';
    writeFileSync(path, '{}');
    utimesSync(path, new Date(0), new Date(0));
    writeFileSync(path + '.reclaim', 'busy');
    expect(() => acquireFileLock(resource)).toThrow('EEXIST');
    expect(existsSync(path)).toBe(true);
  });

  it('recovers a malformed stale lock', () => {
    const resource = tempResource();
    writeFileSync(`${resolve(resource)}.lock`, '{}', 'utf8');
    utimesSync(`${resolve(resource)}.lock`, new Date(0), new Date(0));

    const lock = acquireFileLock(resource);
    expect(existsSync(`${resource}.lock`)).toBe(true);
    lock.release();
    expect(existsSync(`${resource}.lock`)).toBe(false);
  });

  it('does not steal an initializing lock or a long-running live lock', () => {
    const resource = tempResource();
    writeFileSync(`${resource}.lock`, '', 'utf8');
    expect(() => acquireFileLock(resource)).toThrow('being initialized');
    writeFileSync(`${resource}.lock`, JSON.stringify({ pid: process.pid }), 'utf8');
    utimesSync(`${resource}.lock`, new Date(0), new Date(0));
    expect(() => acquireFileLock(resource)).toThrow('Another');
  });
});

function tempResource(): string {
  const directory = mkdtempSync(join(tmpdir(), 'pcc-lock-'));
  tempDirectories.push(directory);
  return join(directory, 'state.sqlite');
}
