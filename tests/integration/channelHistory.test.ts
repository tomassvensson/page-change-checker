import { chromium } from 'playwright';
import type { Browser, Page } from 'playwright';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { runRuleCheck } from '../../src/monitor/capture.js';
import {
  channelMessages,
  channelWindow,
  dismissChannelNotices,
  isDiscordChannel
} from '../../src/monitor/channelCapture.js';
import { confirmEvidence } from '../../src/monitor/rules.js';
import type { MonitorRule } from '../../src/monitor/rules.js';

let browser: Browser, page: Page;
// Exercise the site-specific URL guard on a simulated Page. Browser traffic
// and all extracted permalinks stay on the intercepted example.test origin.
function simulatedAddress(path: string, protocol = 'https:') {
  const address = new URL(page.url());
  address.protocol = protocol;
  address.hostname = 'discord.com';
  address.pathname = path;
  return address.href;
}
beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage();
  await page.route('**/*', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<main></main>' })
  );
  await page.goto('https://example.test/channels/1/2');
}, 30000);
afterAll(async () => {
  await browser.close();
});

it(
  'confirms message bodies and attribution on both reads, never just the newest ID',
  { timeout: 30000 },
  async () => {
    const rule: MonitorRule = {
      kind: 'visibleTextSnapshot',
      id: 'feed',
      selector: 'article',
      increasingIdAttribute: 'id',
      message: 'New posts'
    };
    const channel = simulatedAddress('/channels/1/2');
    const url = vi.spyOn(page, 'url').mockReturnValue(channel);
    const first = '<article id="row-10"><div id="message-content-10">Original</div></article>';
    const next =
      '<article id="row-11"><span id="message-username-11">Writer</span><time datetime="2026-04-01T10:00:00Z"></time><div id="message-content-11">New message</div></article>';
    const last = '<article id="row-12"><div id="message-content-12">Last message</div></article>';
    const scan = (markup: string, baseline = {}) =>
      runRuleCheck(page, [rule], baseline, {
        navigate: async () => {
          await page.setContent('<title>Messages</title><main>' + markup + '</main>');
          return 200;
        },
        authenticate: () => null,
        confirmationWaitMs: 1
      });
    try {
      const { observations } = await scan(first);
      const one = await scan(first + next, observations);
      expect(one.decisions[0].alert).toMatchObject({
        observed: '1 new message',
        channelPosts: [
          {
            text: 'New message',
            link: 'https://example.test/channels/1/2/11'
          }
        ]
      });
      expect(one.decisions[0].alert?.channelPosts?.[0].heading).toContain('Writer');
      const { firstEvidence, evidence, decisions } = await scan(first + next + last, observations);
      expect(decisions[0].alert?.observed).toBe('2 new messages');
      expect(decisions[0].alert?.channelPosts?.[1].heading).toContain('Time unavailable');
      const rows = evidence.inputs.feed.messages!;
      const decide = (messages: typeof rows | undefined) =>
        confirmEvidence(
          [rule],
          firstEvidence,
          { ...evidence, inputs: { feed: { value: '12', messages } } },
          observations
        )[0];
      expect(decide(undefined).confirmed).toBe(false);
      expect(decide(rows.slice(1)).confirmed).toBe(false);
      expect(decide(rows.map((row) => ({ ...row, text: 'Edited' }))).confirmed).toBe(false);
      const plain = {
        ...evidence,
        inputs: { feed: { value: '12', messages: rows.map(({ id, text }) => ({ id, text })) } }
      };
      expect(confirmEvidence([rule], plain, plain, observations)[0].alert?.textDiff?.newText).toBe(
        'New message\n\nLast message'
      );
      const gap = (await scan(last, observations)).decisions[0];
      expect(gap.confirmed).toBe(false);
      expect(gap.reason).toContain('history gap');
    } finally {
      url.mockRestore();
    }
  }
);

it('limits channel-specific controls to the HTTPS channel origin and path', () => {
  const channel = '/channels/1/2';
  const url = vi.spyOn(page, 'url');
  try {
    for (const [address, expected] of [
      [simulatedAddress(channel), true],
      [simulatedAddress('/'), false],
      ['https://discord.com.example.test/channels/1/2', false],
      [simulatedAddress(channel, 'http:'), false],
      ['invalid', false]
    ] as const) {
      url.mockReturnValue(address);
      expect(isDiscordChannel(page)).toBe(expected);
    }
  } finally {
    url.mockRestore();
  }
});

it('retains the cursor for incomplete content while accepting attributed attachments', async () => {
  const rows = page.locator('article');
  await page.setContent('<main></main>');
  await expect(channelMessages(rows)).rejects.toThrow('not fully loaded');
  await page.setContent('<article id="row-12"></article>');
  await expect(channelMessages(rows)).rejects.toThrow('not fully loaded');
  await page.setContent(`<article id="row-12" aria-labelledby="message-username-10">
 <video></video></article><article id="row-10"><span id="message-username-10">Sender</span>
 <div id="message-content-10">Hello</div></article>`);
  const first = await channelWindow(rows);
  expect(first.messages[1]).toMatchObject({
    author: 'Sender',
    text: '[Attachment or embedded media]',
    link: 'https://example.test/channels/1/2/12'
  });
  for (const cursor of ['invalid', '12', '13', '10'])
    expect(await channelWindow(rows, cursor)).toEqual(first);
  await expect(channelWindow(rows, '9')).rejects.toThrow('history gap');
});

it.each([true, false])(
  'requires overlap between scroll windows (overlap: %s) and restores the tail',
  async (overlap) => {
    await page.setContent(
      `<section style="height:100px;overflow:auto"><main style="height:400px"></main></section>`
    );
    await page.evaluate((join) => {
      const scroller = document.querySelector('section')!;
      const render = (ids: number[]) => {
        document.querySelector('main')!.innerHTML = ids
          .map(
            (id) =>
              '<article id="row-' +
              id +
              '"><div id="message-content-' +
              id +
              '">' +
              id +
              '</div></article>'
          )
          .join('');
      };
      render([30, 40]);
      scroller.scrollTop = scroller.scrollHeight;
      scroller.addEventListener('scroll', () => {
        if (scroller.scrollTop < 300) render(join ? [5, 10, 30] : [5, 10, 20]);
      });
    }, overlap);
    const scan = channelWindow(page.locator('article'), '10');
    if (overlap) {
      const result = await scan;
      expect(result.value).toBe('40');
      expect(result.messages.map((m) => m.id)).toEqual(['10', '30', '40']);
    } else await expect(scan).rejects.toThrow('cursor retained');
    expect(await page.locator('section').evaluate((el) => el.scrollTop)).toBe(300);
  }
);

it('never accepts or dismisses sensitive dialogs, and omits their contents from errors', async () => {
  for (const [role, title, editor] of [
    ['alertdialog', 'Special offer', '<input>'],
    ['dialog', 'Personal notice', '']
  ]) {
    await page.setContent(
      `<div role="${role}"><h2>${title}</h2>${editor}<button onclick="this.parentNode.remove()">Close</button></div>`
    );
    const failure = await dismissChannelNotices(page).catch((e: Error) => e.message);
    expect(failure).toContain('Cursor retained');
    expect(failure).not.toContain(title);
    expect(await page.locator('button').count()).toBe(1);
  }
  await page.setContent(
    '<div role="dialog" aria-label="Product update"><button>Accept</button></div>'
  );
  await expect(dismissChannelNotices(page)).rejects.toThrow('no safe dismiss');
  await page.setContent(
    '<div role="dialog" aria-label="Product update"><button onclick="this.parentNode.remove()">Dismiss</button></div>'
  );
  await dismissChannelNotices(page);
  expect(await page.locator('button').count()).toBe(0);
});
