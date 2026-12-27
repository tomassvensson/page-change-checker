import { expect, it, vi } from 'vitest';

import { verifyNativePostgres } from '../../src/monitor/localDoctor.js';

it.each(['127.0.0.1', '::1'])(
  'checks the server at %s without requesting privileged configuration',
  async (host) => {
    const query = vi.fn(() =>
      Promise.resolve(
        '180006|' + host + '|PostgreSQL 18.6 on x86_64-windows, compiled by msvc, 64-bit\r\n'
      )
    );
    await verifyNativePostgres(query);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).not.toHaveBeenCalledWith(expect.stringContaining('data_directory'));
  }
);
it.each([
  '',
  '180006|::1|PostgreSQL 18.6 on x86_64-pc-linux-gnu',
  '180006|192.0.2.1|PostgreSQL 18.6 on x86_64-windows',
  '140002|127.0.0.1|PostgreSQL 14.2 on x86_64-windows',
  '180006|::1'
])('rejects nonlocal, incompatible or incomplete server identities: %s', async (response) => {
  await expect(verifyNativePostgres(() => Promise.resolve(response))).rejects.toThrow(
    'Expected native Windows'
  );
});
