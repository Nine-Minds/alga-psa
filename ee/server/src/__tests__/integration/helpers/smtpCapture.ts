/**
 * In-process SMTP capture for Playwright specs. Accepts every message on a loopback port, parses it
 * with mailparser and keeps it so a spec can read what the app mailed. No auth, no TLS.
 */
import { SMTPServer } from 'smtp-server';
import { simpleParser } from 'mailparser';
import type { AddressInfo } from 'node:net';

type ParsedMail = Awaited<ReturnType<typeof simpleParser>>;

export interface CapturedMail {
  /** Envelope recipients, lower-cased. */
  to: string[];
  parsed: ParsedMail;
  html: string;
  text: string;
}

export interface SmtpCapture {
  host: string;
  port: number;
  messages: CapturedMail[];
  /** Resolves with the first captured message to `recipient` that matches `predicate`, or throws on timeout. */
  waitFor(recipient: string, predicate?: (mail: CapturedMail) => boolean, timeoutMs?: number): Promise<CapturedMail>;
  close(): Promise<void>;
}

export async function startSmtpCapture(
  host = '127.0.0.1',
  acknowledgement: 'accept' | 'disconnect' | 'reject' = 'accept',
): Promise<SmtpCapture> {
  const messages: CapturedMail[] = [];
  const server = new SMTPServer({
    authOptional: true,
    disabledCommands: ['STARTTLS', 'AUTH'],
    logger: false,
    onData(stream, session, callback) {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => {
        simpleParser(Buffer.concat(chunks))
          .then((parsed) => {
            messages.push({
              to: session.envelope.rcptTo.map((r) => r.address.toLowerCase()),
              parsed,
              html: typeof parsed.html === 'string' ? parsed.html : '',
              text: parsed.text ?? '',
            });
            if (acknowledgement === 'disconnect') {
              // The complete DATA arrived. Close before the relay sends any final reply.
              const connection = [...server.connections].find(({ session: active }) => active.id === session.id);
              if (!connection) throw new Error('SMTP capture lost the DATA connection');
              connection.close();
            } else if (acknowledgement === 'reject') {
              callback(Object.assign(new Error('Fixture rejected DATA'), { responseCode: 550 }));
            } else {
              callback();
            }
          })
          .catch((error) => callback(error as Error));
      });
    },
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => resolve());
  });
  const port = (server.server.address() as AddressInfo).port;

  return {
    host,
    port,
    messages,
    async waitFor(recipient, predicate = () => true, timeoutMs = 60_000) {
      const wanted = recipient.toLowerCase();
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const hit = messages.find((m) => m.to.includes(wanted) && predicate(m));
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 250));
      }
      throw new Error(
        `No mail to ${recipient} within ${timeoutMs}ms (captured ${messages.length}: ${messages.map((m) => `${m.to.join(',')} "${m.parsed.subject ?? ''}"`).join('; ')})`,
      );
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
