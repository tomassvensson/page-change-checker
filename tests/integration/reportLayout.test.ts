import { readFileSync } from 'node:fs';

import { chromium } from 'playwright';
import { expect, it } from 'vitest';

import { renderTable } from '../../src/monitor/runtimePolicy.js';

it('keeps long fields within phone, tablet and desktop report viewports', async () => {
  const source = readFileSync(new URL('../../src/monitor/runtime.ts', import.meta.url), 'utf8');
  const css = /<style>[^]*?<\/style>/u.exec(source)?.[0];
  expect(css).toBeTruthy();
  const table = renderTable(
    ['Title', 'URL', 'Status'],
    [['Example', 'x'.repeat(250), 'OK']],
    'No data'
  );
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(css + '<main>' + table + '</main>');
    for (const width of [390, 768, 1440]) {
      await page.setViewportSize({ width, height: 800 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      const label = await page
        .locator('td')
        .first()
        .evaluate((cell) => getComputedStyle(cell, '::before').content);
      expect(label).toBe(width <= 800 ? '"Title"' : 'none');
    }
  } finally {
    await browser.close();
  }
}, 30000);
