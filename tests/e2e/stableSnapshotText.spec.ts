import { expect, test } from '@playwright/test';

import { readElementContent } from '../../src/browser/pageReader.js';

test('slide visibility and responsive copies are stable but real edits remain observable', async ({
  page
}) => {
  await page.setContent(`<main>
    <div class="carousel-item"><h2 style="text-transform:uppercase">Summer sale</h2><p>Save<br>today</p></div>
    <div class="carousel-item" hidden>Winter sale</div>
    <div class="mobile" hidden>Summer sale Save today</div>
    <p>Unrelated</p><p>Unrelated</p><div hidden>Not a slide</div>
  </main>`);
  const read = async () =>
    (
      await readElementContent(
        page,
        {
          cssPath: 'main',
          elementIndex: 0,
          compareMode: 'innerText',
          waitForSelector: null,
          waitForSelectorTimeoutMs: 1000,
          extractRegex: null
        },
        true
      )
    ).content;
  const initial = await read();
  expect(initial).toContain('Summer sale Save today');
  expect(initial).toContain('Winter sale');
  expect(initial).not.toContain('Not a slide');
  expect(initial?.match(/Unrelated/g)).toHaveLength(2);
  await page
    .locator('.carousel-item')
    .evaluateAll((nodes) => nodes.forEach((node) => node.toggleAttribute('hidden')));
  await page.locator('.mobile').evaluate((node) => node.removeAttribute('hidden'));
  expect(await read()).toBe(initial);
  await page
    .locator('main > p')
    .first()
    .evaluate((node) => {
      node.textContent = 'Winter sale';
    });
  const duplicate = await read();
  expect(duplicate?.match(/Winter sale/g)).toHaveLength(2);
  await page
    .locator('main > p')
    .first()
    .evaluate((node) => {
      node.textContent = 'Summer sale Save today';
    });
  expect(await read()).not.toBe(duplicate);
  await page.locator('.carousel-item h2').evaluate((node) => {
    node.textContent = 'New offer';
  });
  expect(await read()).toContain('New offer');
  await page
    .locator('.carousel-item')
    .last()
    .evaluate((node) => node.remove());
  expect(await read()).not.toContain('Winter sale');
});
