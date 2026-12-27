import { expect, it } from 'vitest';

import { summary } from '../reporters/summary.js';

it('lists every retried test even outside the slowest ten, without multiline markup', () => {
  const rows = Array.from({ length: 11 }, (_, n) => ({
    name: 'case-' + n,
    ms: n + 3,
    retries: 0,
    flaky: false
  }));
  rows.push(
    { name: 'recovered|\n<details>', ms: 1, retries: 1, flaky: true },
    { name: 'still fails', ms: 2, retries: 1, flaky: false }
  );
  const report = summary('Vitest', rows);
  expect(report).toContain('13 tests timed, 2 retried, 1 flaky');
  expect(report).toContain('Flaky');
  expect(report).toContain('still fails');
  expect(report).not.toContain('case-0');
  expect(report).not.toContain('<details>');
  expect(report.indexOf('case-10')).toBeLessThan(report.indexOf('case-9'));
});
