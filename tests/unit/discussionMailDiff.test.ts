import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, it } from 'vitest';

import { MonitorJournal } from '../../src/monitor/journal.js';
import type { FrozenMail } from '../../src/monitor/mail.js';
import { projectMonitorMail } from '../../src/monitor/mail.js';
import type { MonitorRule, PageEvidence } from '../../src/monitor/rules.js';
import { acceptedObservations, confirmEvidence } from '../../src/monitor/rules.js';

it('colors confirmed discussion additions without exposing prior posts, IDs, or the full feed', async () => {
  const rule: MonitorRule = {
    id: 'discussion',
    kind: 'visibleTextSnapshot',
    discussionSnapshot: true,
    selector: 'main',
    message: 'Discussion activity'
  };
  const target = { id: 'test', label: 'Discussion', url: 'https://feed.example.test/' };
  const at = '2026-01-02T12:00:00Z';
  const observation = (revision: number, body: object): PageEvidence => ({
    at,
    title: target.label,
    text: 'Previous content and unrelated recommendations',
    finalUrl: target.url,
    httpStatus: 200,
    authentication: 'validated',
    inputs: {
      discussion: { value: `${revision}\n1 new post; 1 new reply\n${JSON.stringify(body)}` }
    }
  });
  const first = observation(1, {
    posts: [],
    additions: [{ kind: 'post', text: 'Previous content' }]
  });
  const second = observation(2, {
    posts: ['opaque-thread-id'],
    additions: [
      { kind: 'post', text: 'New article' },
      {
        kind: 'reply',
        text: 'A new comment',
        author: 'A <reader>',
        posted: '2026-01-02T10:12:34Z'
      },
      {
        kind: 'reply',
        text: '<em>actual reply</em>',
        url: 'https://feed.example.test/thread#reply'
      }
    ]
  });
  const baseline = acceptedObservations(confirmEvidence([rule], first, first));
  const decision = confirmEvidence([rule], second, second, baseline)[0];
  expect(decision.changed).toBe(true);
  expect(decision.alert?.textDiff?.newText).toContain('New reply: A <reader> — ');
  expect(decision.alert?.textDiff?.newText).toContain('11:12:34');

  const journal = new MonitorJournal(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'discussion-mail-'));
  const screenshotPath = join(dir, 'capture.png');
  writeFileSync(screenshotPath, Buffer.from('PNG'));
  try {
    journal.addEvent({
      id: 'example-event',
      target: target.id,
      at,
      kind: 'content',
      payload: {
        ...target,
        title: target.label,
        status: 'alert',
        checkedAt: at,
        text: second.text,
        screenshotPath,
        alerts: [decision.alert]
      }
    });
    expect(
      await projectMonitorMail(journal, {
        targets: [target],
        checks: [],
        recipients: ['test@example.test'],
        subjectPrefix: 'Test',
        since: '2026-01-01T00:00:00Z',
        now: '2026-01-02T13:00:00Z',
        sendEvents: true
      })
    ).toBe(1);
    const mail = JSON.parse(journal.pending()[0].payload) as FrozenMail;
    expect(mail.html).toContain('background:#dcfce7');
    expect(mail.html).toContain('A &lt;reader&gt;');
    expect(mail.text).toContain('A new comment');
    expect(mail.html).toContain('+ New reply: &lt;em&gt;actual reply&lt;/em&gt;');
    for (const body of [mail.html, mail.portableHtml]) {
      expect(body).toContain('<h3>New posts and replies</h3>');
      expect(body).toContain('Original screenshot');
      expect(body.indexOf('+ New reply:')).toBeLessThan(body.indexOf('Original screenshot'));
    }
    expect(mail.html).toContain(
      '<a href="https://feed.example.test/thread#reply">Open new reply</a>'
    );
    expect(mail.html).not.toContain('background:#fee2e2');
    expect(mail.html).not.toContain('opaque-thread-id');
    expect(mail.html).not.toContain('Captured page text');
    expect(mail.text).not.toContain('Previous content');
    expect(mail.text).toContain('+ New post: New article');
  } finally {
    journal.close();
    unlinkSync(screenshotPath);
    rmdirSync(dir);
  }
});
