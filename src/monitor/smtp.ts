import nodemailer from 'nodemailer';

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
