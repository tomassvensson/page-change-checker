import { expect, test } from '@playwright/test';

import { channelMessages, dismissChannelNotices } from '../../src/monitor/channelCapture.js';
import { acceptedObservations, confirmEvidence } from '../../src/monitor/rules.js';
import type { MonitorRule, PageEvidence } from '../../src/monitor/rules.js';

test('dismiss stacked promotional notices and report only new message bodies', async ({ page }) => {
  await page.route('https://example.test/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<main></main>' })
  );
  await page.goto('https://example.test/channels/99/1');
  await page.setContent(`
    <article id="chat-messages-1-12"><div id="message-content-12"><img class="emoji" alt=":thumbsup:"></div><span>Reaction</span></article>
    <article id="chat-messages-1-10"><div id="message-content-10">Old</div></article>
    <article id="chat-messages-1-11"><span id="message-username-11">Example</span><time datetime="2026-12-19T12:03:32Z"></time><div id="message-content-11">First</div></article>
    <div role="dialog"><h2>What's new</h2><button onclick="this.parentNode.remove()">Close</button></div>
    <div role="dialog"><h2>Nitro</h2><button onclick="this.parentNode.remove()">Not now</button></div>`);
  await dismissChannelNotices(page);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const rule: MonitorRule = {
    kind: 'visibleTextSnapshot',
    id: 'feed',
    selector: 'article',
    increasingIdAttribute: 'id',
    message: 'New posts'
  };
  const before: PageEvidence = {
    title: 'Channel',
    text: 'Channel loaded',
    finalUrl: 'https://example.test',
    httpStatus: 200,
    authentication: 'validated',
    at: new Date().toISOString(),
    inputs: { feed: { value: '10' } }
  };
  const baseline = acceptedObservations(confirmEvidence([rule], before, before));
  const now = { ...before, inputs: { feed: await channelMessages(page.locator('article')) } };
  const decision = confirmEvidence([rule], now, now, baseline)[0];
  expect(decision.alert?.channelPosts?.map((post) => post.text)).toEqual(['First', '👍']);
  expect(decision.alert?.channelPosts?.[0].heading).toMatch(/Example.*19\.12\.2026.*13:03:32/u);
  expect(decision.alert?.textDiff?.newText).toContain('https://example.test/channels/99/1/11');
  const messages = now.inputs.feed.messages;
  const incomplete = {
    ...now,
    inputs: { feed: { value: '12', messages: [messages[0], messages[2]] } }
  };
  expect(confirmEvidence([rule], now, incomplete, baseline)[0].confirmed).toBe(false);
  const gap = { ...now, inputs: { feed: { value: '12', messages: messages.slice(1) } } };
  expect(confirmEvidence([rule], gap, gap, baseline)[0].confirmed).toBe(false);
  expect(decision.observation?.value).toBe('12');
});

test('leaves unrelated prompts alone and rejects covered captures', async ({ page }) => {
  await page.setContent('<div role="dialog"><h2>Verify account</h2><button>Close</button></div>');
  await expect(dismissChannelNotices(page)).rejects.toThrow('Unrecognized');
  await expect(page.getByRole('dialog')).toBeVisible();
});
