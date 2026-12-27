import { appendFileSync } from 'node:fs';

export interface Timing {
  name: string;
  ms: number;
  retries: number;
  flaky: boolean;
}

export function summary(suite: string, rows: Timing[]) {
  const ranked = [...rows].sort((a, b) => b.ms - a.ms);
  const retried = ranked.filter((r) => r.retries || r.flaky);
  const visible = new Set([...retried, ...ranked.slice(0, 10)]);
  return [
    '### ' +
      suite +
      ' — ' +
      rows.length +
      ' tests timed, ' +
      retried.length +
      ' retried, ' +
      rows.filter((r) => r.flaky).length +
      ' flaky',
    '',
    'Retried tests and ten slowest tests. A flaky pass fails CI.',
    '',
    '| Test | Duration (ms) | Retries | Result |',
    '| --- | ---: | ---: | --- |',
    ...Array.from(visible, (row) => {
      const name = row.name.replace(/[\r\n|`<>]/gu, ' ').slice(0, 240);
      return (
        '| `' +
        name +
        '` | ' +
        Math.round(row.ms) +
        ' | ' +
        row.retries +
        ' | ' +
        (row.flaky ? 'Flaky' : row.retries ? 'Retried' : '—') +
        ' |'
      );
    }),
    '',
    ''
  ].join('\n');
}

export function writeTiming(suite: string, rows: Timing[]) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (file) appendFileSync(file, summary(suite, rows));
  else console.log(summary(suite, rows));
}
