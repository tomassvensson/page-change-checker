import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

import { atomicWrite } from './journal.js';

/** Publish without overwriting a competing writer. Verify existing archives
 * before the caller can discard its source. */
function writeOnce(path: string, content: Buffer, compress = false) {
  const stage = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(stage, compress ? gzipSync(content) : content, {
      flag: 'wx',
      mode: 0o600,
      flush: true
    });
    try {
      linkSync(stage, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const stored = readFileSync(path);
    if (
      !(compress ? gunzipSync(stored, { maxOutputLength: content.length + 1 }) : stored).equals(
        content
      )
    )
      throw new Error('Evidence integrity mismatch; original retained');
  } finally {
    rmSync(stage, { force: true });
  }
}

/** Content-addressed local archive. Metadata survives expiry; statistical history
 * is never pruned. No remote URL, filesystem path or executable input is accepted. */
export class EvidenceStore {
  constructor(
    private readonly root: string,
    private readonly days = 90
  ) {
    mkdirSync(root, { recursive: true });
  }
  put(bundle: unknown, png?: Buffer, now = new Date().toISOString()) {
    const json = JSON.stringify(bundle),
      id = createHash('sha256')
        .update(json)
        .update(png ?? '')
        .digest('hex');
    if (png) writeOnce(join(this.root, `${id}.png`), png);
    atomicWrite(
      join(this.root, `${id}.json`),
      JSON.stringify({
        id,
        created: now,
        expires: new Date(Date.parse(now) + this.days * 86400000).toISOString(),
        bundle,
        png: Boolean(png),
        expired: false
      })
    );
    return id;
  }
  get(id: string) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid evidence identity');
    return JSON.parse(readFileSync(join(this.root, `${id}.json`), 'utf8')) as {
      id: string;
      created: string;
      expires: string;
      bundle: unknown;
      png: boolean;
      expired: boolean;
    };
  }
  imagePath(id: string) {
    const meta = this.get(id);
    return meta.png && !meta.expired ? join(this.root, `${id}.png`) : null;
  }
  expire(now = new Date().toISOString(), retainIds: string[] = []) {
    return this.expireBatch(now, retainIds).count;
  }
  /** One directory scan per sweep. Fixed-width IDs make resuming independent of
   * directory size. Recheck retention on every batch; new files join next sweep. */
  sweep(now: string, retainIds: string[], cursor: string, limit = 128) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 4096)
      throw Error('Invalid sweep size');
    const index = join(this.root, '.expiry-index');
    const offset =
      /^offset:[0-9]{1,12}$/u.test(cursor) && existsSync(index) ? Number(cursor.slice(7)) : 0;
    if (!offset) {
      const ids = readdirSync(this.root)
        .filter((f) => /^[a-f0-9]{64}\.json$/u.test(f))
        .map((f) => f.slice(0, 64));
      atomicWrite(index, ids.join(''));
    }
    const buffer = Buffer.alloc((limit + 1) * 64);
    const fd = openSync(index, 'r');
    let length = 0;
    try {
      while (length < buffer.length) {
        const n = readSync(fd, buffer, length, buffer.length - length, offset * 64 + length);
        if (!n) break;
        length += n;
      }
    } finally {
      closeSync(fd);
    }
    const ids = buffer.toString('latin1', 0, length);
    if (length % 64 || /[^a-f0-9]/u.test(ids)) {
      rmSync(index, { force: true });
      throw Error('Invalid expiry index; next sweep will rebuild');
    }
    const batch = (ids.slice(0, limit * 64).match(/.{64}/gu) ?? []).map((id) => id + '.json');
    return {
      count: this.expireFiles(batch, now, retainIds),
      cursor: length > limit * 64 ? 'offset:' + String(offset + limit) : ''
    };
  }
  expireBatch(now: string, retainIds: string[], after = '', limit = Infinity) {
    const files = readdirSync(this.root)
      .filter((f) => f > after && /^[a-f0-9]{64}\.json$/.test(f))
      .sort();
    const batch = files.slice(0, limit);
    return {
      count: this.expireFiles(batch, now, retainIds),
      cursor: files.length > batch.length ? (batch.at(-1) ?? after) : ''
    };
  }
  private expireFiles(batch: string[], now: string, retainIds: string[]) {
    const retained = new Set(retainIds);
    let count = 0;
    for (const file of batch) {
      const id = file.slice(0, -5),
        meta = this.get(id);
      if (!meta.expired && meta.expires < now && !retained.has(id)) {
        rmSync(join(this.root, `${id}.png`), { force: true });
        atomicWrite(
          join(this.root, file),
          JSON.stringify({ ...meta, bundle: null, expired: true })
        );
        count++;
      }
    }
    return count;
  }
  archiveMail(id: string, payload: string) {
    const name = createHash('sha256').update(id).digest('hex') + '.mail.json.gz',
      path = join(this.root, name);
    writeOnce(path, Buffer.from(payload), true);
    return name;
  }
}
