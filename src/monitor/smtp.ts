import { createHash } from 'node:crypto';

import nodemailer from 'nodemailer';

import type { MailRecord } from './journal.js';
import { verifyAcceptance } from './mail.js';
import { parseQueuedMail } from './runtimeTypes.js';

/** One policy for the operator's connectivity probe and all local senders.
 * All evidence is attached from explicit buffers, never from an input path. */
export function monitorTransport(
  smtp: { host: string; port: number; secure: boolean },
  credential: { user: string; password: string }
) {
  return nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    requireTLS: !smtp.secure,
    auth: { user: credential.user, pass: credential.password },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 30000,
    disableFileAccess: true,
    disableUrlAccess: true
  });
}

export async function sendQueuedMail(
  pending: MailRecord,
  getTransport: () => ReturnType<typeof monitorTransport>,
  recipients: readonly string[],
  from: { name: string; address: string },
  monitorHostname: string
) {
  const payload = parseQueuedMail(pending.payload);
  const recipient = payload.recipient;
  if (!recipients.includes(recipient))
    throw Object.assign(
      new Error('Recipient configuration changed; archived mail needs rerouting'),
      { code: 'EMESSAGE' }
    );
  const info = await getTransport().sendMail({
    from,
    to: [recipient],
    messageId: `<${createHash('sha256').update(pending.id).digest('hex')}@${monitorHostname}>`,
    subject: payload.subject,
    text: payload.text,
    html: payload.html,
    attachments: [
      ...(payload.portableHtml === ''
        ? []
        : [
            {
              filename: 'monitor-report.html',
              content: payload.portableHtml ?? payload.html,
              contentType: 'text/html'
            }
          ]),
      ...payload.attachments.map((a) => ({
        ...a,
        content: Buffer.from(a.content, 'base64')
      }))
    ]
  });
  verifyAcceptance(info, recipient);
}
