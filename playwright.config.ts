import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e',
  ...(process.env.PCC_CI_REPORTS === '1' && {
    retries: 1,
    failOnFlakyTests: true,
    reporter: [['list'], ['./tests/reporters/playwright.ts']] as [string][]
  }),
  timeout: 120_000,
  use: {
    browserName: 'chromium'
  }
});
