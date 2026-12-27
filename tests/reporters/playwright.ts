import type { FullConfig, Reporter, Suite } from '@playwright/test/reporter';

import { writeTiming } from './summary.js';

export default class BrowserTiming implements Reporter {
  private suite?: Suite;
  onBegin(_config: FullConfig, suite: Suite) {
    this.suite = suite;
  }
  onEnd() {
    const rows = (this.suite?.allTests() ?? []).map((test) => ({
      name: test.titlePath().filter(Boolean).join(' > '),
      ms: test.results.reduce((n, r) => n + r.duration, 0),
      retries: Math.max(0, test.results.length - 1),
      flaky: test.outcome() === 'flaky'
    }));
    writeTiming('Playwright', rows);
  }
}
