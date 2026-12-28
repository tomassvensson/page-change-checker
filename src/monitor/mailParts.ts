import type { FrozenMail } from './mail.js';

type Projection = { id: string; eventIds: string[]; payload: FrozenMail };

// Allow for base64 expansion, MIME boundaries and headers. Content is already
// base64 for binary parts. This budget is deliberately conservative, not a
// promise about a particular SMTP provider's wire encoding.
function estimate(mail: FrozenMail) {
  const body = [mail.html, mail.portableHtml, mail.text, mail.subject].reduce(
    (n, s) => n + Buffer.byteLength(s),
    0
  );
  return (
    8192 +
    body * 2 +
    mail.attachments.reduce((n, a) => n + 1024 + Math.ceil(a.content.length * 1.05), 0)
  );
}

export function mailParts(message: Projection, budget = 16 * 1024 * 1024): Projection[] {
  const { payload } = message;
  if (estimate(payload) <= budget) return [message];
  // Avoid attaching another full copy of images already embedded via CID.
  const lean = { ...payload, portableHtml: '' };
  if (estimate(lean) <= budget) return [{ ...message, payload: lean }];
  const summary = {
    ...lean,
    attachments: [],
    html: lean.html.replaceAll(
      /<a href="cid:[^"]+"><img [^>]+><\/a>/gu,
      '<p>See separate evidence email or retained local report.</p>'
    )
  };
  const parts: Projection[] = [{ ...message, payload: summary }];
  for (const image of payload.attachments) {
    const part = {
      ...lean,
      fullCoverage: false,
      dailyDate: null,
      subject: payload.subject + ' — evidence ' + parts.length,
      html:
        '<p>Evidence for the accompanying monitor report.</p><img alt="Evidence" src="cid:' +
        image.cid +
        '">',
      text: 'Evidence for the accompanying monitor report.',
      attachments: [image]
    };
    if (estimate(part) > budget) {
      summary.html +=
        '<p>Oversized evidence retained locally. See the evidence ID in this report.</p>';
      summary.text += '\nOversized evidence retained locally: ' + image.filename;
      continue;
    }
    parts.push({ id: message.id + ':evidence:' + image.cid, eventIds: [], payload: part });
  }
  if (estimate(summary) > budget) splitText(parts, budget);
  return parts;
}

function splitText(parts: Projection[], budget: number) {
  const { id, payload: summary } = parts[0];
  const title = summary.subject;
  // Keep the entire plain-text report. Never split a surrogate pair or
  // interpret a fragment of captured page text as HTML.
  const text = summary.text;
  summary.html = '';
  summary.text = '';
  summary.fullCoverage = false;
  const size = Math.floor((budget - estimate(summary) - 512) / 6);
  if (size < 2) throw new Error('Mail headers exceed email budget');
  let offset = 0;
  let number = 0;
  while (offset < text.length) {
    let end = Math.min(text.length, offset + size);
    if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1])) end--;
    const body = text.slice(offset, end);
    number++;
    const subject = title + ' — text ' + number;
    if (number === 1) Object.assign(summary, { text: body, subject });
    else
      parts.push({
        id: id + ':text:' + number,
        eventIds: [],
        payload: { ...summary, text: body, subject, dailyDate: null }
      });
    offset = end;
  }
}
