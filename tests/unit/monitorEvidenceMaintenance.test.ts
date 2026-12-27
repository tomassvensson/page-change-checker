import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, it } from 'vitest';

import { EvidenceStore } from '../../src/monitor/evidence.js';

it('rejects truncated archives and mismatched images', () => {
  const root = mkdtempSync(join(tmpdir(), 'evidence-integrity-'));
  try {
    const store = new EvidenceStore(root);
    const name = store.archiveMail('mail', 'payload');
    expect(store.archiveMail('mail', 'payload')).toBe(name);
    writeFileSync(join(root, name), 'partial');
    expect(() => store.archiveMail('mail', 'payload')).toThrow();
    const put = () => store.put({}, Buffer.from('image'));
    writeFileSync(join(root, put() + '.png'), 'partial');
    expect(put).toThrow('integrity mismatch');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('resumes bounded cleanup and protects retained evidence across batches', () => {
  const root = mkdtempSync(join(tmpdir(), 'evidence-maintenance-'));
  try {
    const store = new EvidenceStore(root, 1);
    const ids = ['one', 'two', 'three']
      .map((text) => store.put({ text }, Buffer.from('synthetic'), '2026-01-01T00:00:00Z'))
      .sort();
    const now = '2026-01-03T00:00:00Z';
    const first = store.expireBatch(now, [ids[1]], '', 1);
    expect(first).toEqual({ count: 1, cursor: ids[0] + '.json' });
    expect(store.get(ids[2]).expired).toBe(false);
    const second = store.expireBatch(now, [ids[1]], first.cursor, 1);
    expect(second).toEqual({ count: 0, cursor: ids[1] + '.json' });
    expect(store.expireBatch(now, [ids[1]], second.cursor, 1)).toEqual({ count: 1, cursor: '' });
    expect(store.imagePath(ids[1])).not.toBeNull();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
