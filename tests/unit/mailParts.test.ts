import { expect, it } from 'vitest';

import { mailParts } from '../../src/monitor/mailParts.js';

function fixture() {
  const attachments = ['a', 'b'].map((cid) => ({
    filename: cid + '.png',
    cid,
    contentType: 'image/png',
    content: 'A'.repeat(7000)
  }));
  return {
    id: 'digest',
    eventIds: ['change'],
    payload: {
      attachments,
      subject: 'Summary',
      recipient: 'user@example.test',
      cutoff: '2026-01-01',
      dailyDate: '2026-01-01',
      fullCoverage: true,
      text: 'New message',
      html: '<a href="cid:a"><img src="cid:a"></a>',
      portableHtml: 'a'.repeat(20000)
    }
  };
}

it('keeps small mail intact and removes the portable duplicate before splitting', () => {
  const original = fixture();
  expect(mailParts(original)).toEqual([original]);
  const lean = mailParts(original, 32000);
  expect(lean).toHaveLength(1);
  expect(lean[0].payload.portableHtml).toBe('');
  expect(lean[0].payload.attachments).toHaveLength(2);
  const split = mailParts(original, 20000);
  expect(split).toHaveLength(3);
  expect(split.flatMap((m) => m.eventIds)).toEqual(['change']);
  expect(split.map((m) => m.payload.dailyDate)).toEqual(['2026-01-01', null, null]);
  expect(split[0].payload.html).not.toContain('cid:');
  expect(split.flatMap((m) => m.payload.attachments)).toEqual(original.payload.attachments);
  expect(mailParts(original, 20000)).toEqual(split);
  expect(mailParts(original, 13000)[0].payload.text).toContain('retained locally');
});

it('preserves long multilingual text across independently retryable parts', () => {
  const original = fixture();
  original.payload.text = '📖Ä界'.repeat(3000);
  const parts = mailParts(original, 20000);
  expect(new Set(parts.map((m) => m.id)).size).toBe(parts.length);
  const texts = parts.filter((p) => !p.payload.attachments.length);
  expect(texts.length).toBeGreaterThan(1);
  for (const { payload } of texts) {
    expect(payload.html).toBe('');
    expect(Buffer.from(payload.text).toString('utf8')).toBe(payload.text);
  }
  expect(texts.map((p) => p.payload.text).join('')).toBe(original.payload.text);
  expect(() => mailParts(original, 200)).toThrow('headers');
});
