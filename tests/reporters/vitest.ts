import type { Reporter, TestCase } from 'vitest/node';

import { writeTiming, type Timing } from './summary.js';

export default class TestTiming implements Reporter {
  private readonly rows: Timing[] = [];
  onTestCaseResult(test: TestCase) {
    const d = test.diagnostic();
    if (d)
      this.rows.push({
        name: test.module.relativeModuleId + ' > ' + test.fullName,
        ms: d.duration,
        retries: d.retryCount,
        flaky: d.flaky
      });
  }
  onTestRunEnd() {
    writeTiming('Vitest', this.rows);
    if (this.rows.some((row) => row.flaky))
      throw new Error('Tests passed only on retry; see CI timing summary');
  }
}
