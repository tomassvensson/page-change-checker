import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';

import { SMTPServer } from 'smtp-server';

export async function smtpSink() {
  const directory = mkdtempSync(join(tmpdir(), 'monitor-tls-'));
  const previous = getCACertificates('default');
  const credential = { user: 'sender', password: randomUUID() };
  const accepted: string[] = [];
  let attempts = 0;
  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-config',
        '-',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
        '-addext',
        'subjectAltName=IP:127.0.0.1',
        '-keyout',
        'key.pem',
        '-out',
        'cert.pem'
      ],
      {
        cwd: directory,
        stdio: ['pipe', 'ignore', 'pipe'],
        input: '[req]\ndistinguished_name=dn\n[dn]\n',
        env: { ...process.env, MSYS2_ARG_CONV_EXCL: '*' },
        windowsHide: true,
        timeout: 30000
      }
    );
    const cert = readFileSync(join(directory, 'cert.pem'));
    const server = new SMTPServer({
      cert,
      key: readFileSync(join(directory, 'key.pem')),
      disableReverseLookup: true,
      onAuth(auth, session, done) {
        if (
          !session.secure ||
          auth.username !== credential.user ||
          auth.password !== credential.password
        )
          return done(new Error('Authentication failed'));
        done(null, { user: credential.user });
      },
      onData(stream, _session, done) {
        const parts: Buffer[] = [];
        stream.on('data', (part: Buffer) => parts.push(part));
        stream.on('end', () => {
          if (++attempts === 1)
            return done(Object.assign(new Error('Temporary outage'), { responseCode: 451 }));
          accepted.push(Buffer.concat(parts).toString('ascii'));
          done();
        });
      }
    });
    const ready = once(server.server, 'listening');
    server.listen(0, '127.0.0.1');
    await ready;
    const address = server.server.address();
    if (!address || typeof address === 'string') throw new Error('No fixture port');
    setDefaultCACertificates([...previous, cert.toString()]);
    return {
      credential,
      accepted,
      smtp: { host: '127.0.0.1', port: address.port, secure: false },
      close: () => {
        setDefaultCACertificates(previous);
        server.close();
      }
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
