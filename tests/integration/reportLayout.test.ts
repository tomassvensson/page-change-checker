import { chromium } from 'playwright';
import { expect, it } from 'vitest';

import { renderReport } from '../../src/monitor/reportLayout.js';
import { errorResult } from '../../src/monitor/runtimePolicy.js';

it('keeps long fields within phone, tablet and desktop report viewports', async () => {
  const now = new Date('2026-10-10T12:00:00Z');
  const target = { id: 'a', label: 'Example', url: 'https://example.test', rules: [] };
  const failed = errorResult(target, now, 'x'.repeat(250));
  const html = renderReport(
    { monitorHostname: 'demo', reportsDir: process.cwd(), monitorDir: process.cwd() },
    [
      failed,
      {
        ...failed,
        id: 'b',
        error: null,
        status: 'unchanged',
        observationsValidated: true,
        httpStatus: 200,
        notes: ['Verified']
      },
      {
        ...failed,
        id: 'c',
        error: null,
        status: 'alert',
        observationsValidated: true,
        alerts: [
          {
            id: 'sample',
            message: 'Example',
            observed: 'Value',
            fingerprint: 'example',
            textDiff: { oldText: 'Old', newText: 'New' }
          }
        ]
      },
      { ...failed, id: 'd', error: null, status: 'warning', warnings: ['Check deferred'] }
    ],
    now,
    { status: 'error', message: 'Mail delayed' },
    {
      periodHtml: '<p>Earlier failures</p>',
      skippedTargets: [
        {
          ...target,
          title: 'Not yet due',
          checkedAt: null,
          lastInterestingChangeAt: null,
          reason: 'Not due yet'
        }
      ]
    }
  );
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ javaScriptEnabled: false, offline: true });
    await page.setContent(html);
    for (const width of [390, 768, 1440]) {
      await page.setViewportSize({ width, height: 800 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      const label = await page
        .locator('td[data-label]')
        .first()
        .evaluate((cell) => getComputedStyle(cell, '::before').content);
      expect(label).toBe(width <= 800 ? '"Title"' : 'none');
      await page.getByLabel('Needs attention', { exact: true }).check();
      expect(await page.locator('.view:visible').count()).toBe(1);
      expect(await page.locator('.failed').isVisible()).toBe(true);
      await page.getByLabel('Changed', { exact: true }).check();
      expect(await page.getByText('Text diff', { exact: true }).isVisible()).toBe(true);
      await page.getByLabel('Unchanged', { exact: true }).check();
      expect(await page.getByText('Verified', { exact: true }).isVisible()).toBe(true);
      await page.getByLabel('Not checked', { exact: true }).check();
      expect(await page.getByText('Not due yet', { exact: true }).isVisible()).toBe(true);
      await page.getByLabel('All', { exact: true }).check();
      expect(await page.locator('.view:visible').count()).toBe(6);
    }
  } finally {
    await browser.close();
  }
}, 30000);
