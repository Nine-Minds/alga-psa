/**
 * Tests for the SMTP provider's nodemailer mail-options construction
 * and config validation (no real SMTP connection is made).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EmailMessage } from '@alga-psa/types';

const createTransportMock = vi.fn();

vi.mock('nodemailer', () => ({
  default: {
    createTransport: (...args: unknown[]) => createTransportMock(...args)
  }
}));

import { SMTPEmailProvider } from '../SMTPEmailProvider';

function createTransporterMock() {
  return {
    verify: vi.fn(async () => true),
    // Explicit arg signature: vitest 4 types mock.calls from the implementation.
    sendMail: vi.fn(async (_options?: any) => ({
      messageId: '<smtp-msg-1@test>',
      response: '250 OK',
      envelope: { from: 'noreply@alga.test', to: ['one@example.com'] }
    }))
  };
}

const validConfig = {
  host: 'smtp.example.com',
  port: 587,
  username: 'mailer',
  password: 'secret',
  from: 'noreply@alga.test'
};

async function initializedProvider() {
  const transporter = createTransporterMock();
  createTransportMock.mockReturnValue(transporter);
  const provider = new SMTPEmailProvider('smtp-test');
  await provider.initialize(validConfig);
  return { provider, transporter };
}

function baseMessage(overrides: Partial<EmailMessage> = {}): EmailMessage {
  return {
    from: { email: 'noreply@alga.test', name: 'AlgaPSA' },
    to: [{ email: 'one@example.com', name: 'One' }, { email: 'two@example.com' }],
    subject: 'Test subject',
    text: 'plain body',
    html: '<p>html body</p>',
    ...overrides
  };
}

describe('SMTPEmailProvider mail options construction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('creates the transport with the validated config', async () => {
    await initializedProvider();

    expect(createTransportMock).toHaveBeenCalledWith({
      host: 'smtp.example.com',
      port: 587,
      secure: false,
      auth: { user: 'mailer', pass: 'secret' },
      tls: { rejectUnauthorized: true }
    });
  });

  it('formats named and bare addresses and joins multiple recipients', async () => {
    const { provider, transporter } = await initializedProvider();

    await provider.sendEmail(baseMessage(), 'tenant-1');

    expect(transporter.sendMail).toHaveBeenCalledWith({
      from: '"AlgaPSA" <noreply@alga.test>',
      to: '"One" <one@example.com>, two@example.com',
      subject: 'Test subject',
      text: 'plain body',
      html: '<p>html body</p>'
    });
  });

  it.each(['Example MSP', 'Example MSP Portal'])(
    'serializes the %s display name in the From header',
    async (name) => {
      const { provider, transporter } = await initializedProvider();

      await provider.sendEmail(baseMessage({
        from: { email: 'notifications@example.test', name },
      }), 'tenant-1');

      expect(transporter.sendMail.mock.calls[0][0].from)
        .toBe(`"${name}" <notifications@example.test>`);
    }
  );

  it('includes cc, bcc, replyTo, headers and converted attachments when present', async () => {
    const { provider, transporter } = await initializedProvider();
    const content = Buffer.from('attachment-bytes');

    await provider.sendEmail(
      baseMessage({
        cc: [{ email: 'cc@example.com', name: 'Carbon Copy' }],
        bcc: [{ email: 'bcc@example.com' }],
        replyTo: { email: 'reply@example.com' },
        headers: { 'X-Custom': 'yes' },
        attachments: [
          { filename: 'invoice.pdf', content, contentType: 'application/pdf', cid: 'inv-1' },
          { filename: 'note.txt', content: 'hello' }
        ]
      }),
      'tenant-1'
    );

    const mailOptions = transporter.sendMail.mock.calls[0][0];
    expect(mailOptions.cc).toBe('"Carbon Copy" <cc@example.com>');
    expect(mailOptions.bcc).toBe('bcc@example.com');
    expect(mailOptions.replyTo).toBe('reply@example.com');
    expect(mailOptions.headers).toEqual({ 'X-Custom': 'yes' });
    expect(mailOptions.attachments).toEqual([
      // A cid attachment is inline, not a file Outlook lists beside the message.
      { filename: 'invoice.pdf', content, contentType: 'application/pdf', cid: 'inv-1', contentDisposition: 'inline' },
      { filename: 'note.txt', content: 'hello' }
    ]);
  });

  it('returns a successful result carrying the transport message id', async () => {
    const { provider } = await initializedProvider();

    const result = await provider.sendEmail(baseMessage(), 'tenant-1');

    expect(result).toMatchObject({
      success: true,
      messageId: '<smtp-msg-1@test>',
      providerMessageId: '<smtp-msg-1@test>',
      providerType: 'smtp',
      metadata: {
        response: '250 OK',
        envelope: { from: 'noreply@alga.test', to: ['one@example.com'] }
      }
    });
  });

  it('flags transient transport failures as retryable in the result metadata', async () => {
    const { provider, transporter } = await initializedProvider();
    transporter.sendMail.mockRejectedValueOnce(
      Object.assign(new Error('connection reset'), { code: 'ECONNRESET', command: 'CONN' })
    );

    const result = await provider.sendEmail(baseMessage(), 'tenant-1');

    expect(result.success).toBe(false);
    expect(result.error).toBe(
      'SMTP send failed. Check the SMTP host, port, credentials, and TLS settings.'
    );
    expect(result.error).not.toContain('connection reset');
    expect(result.metadata).toMatchObject({
      errorCode: 'ECONNRESET',
      command: 'CONN',
      definitelyNotSent: true,
      retryable: true
    });
  });

  it.each([
    [{ code: 'ECONNECTION', command: 'CONN' }, false],
    [{ code: 'ETIMEDOUT', command: 'CONN', timeoutType: 'SOCKET_TIMEOUT' }, false],
    [{ code: 'ETIMEDOUT', command: 'CONN', timeoutType: 'GREETING_TIMEOUT' }, true],
    [{ code: 'ESOCKET', originalCode: 'ECONNREFUSED', command: 'CONN' }, true],
    [{ code: 'EAUTH', command: 'AUTH PLAIN' }, true],
    [{ code: 'EMESSAGE', responseCode: 550, command: 'DATA' }, true],
  ])('classifies a single-attempt SMTP failure using protocol evidence (%j)', async (error, definitelyNotSent) => {
    const { provider, transporter } = await initializedProvider();
    transporter.sendMail.mockRejectedValueOnce(Object.assign(new Error('SMTP failure'), error));

    const result = await provider.sendEmail(baseMessage({ singleAttempt: true }), 'tenant-1');

    expect(result).toMatchObject({ success: false, metadata: { definitelyNotSent } });
    expect(transporter.sendMail).toHaveBeenCalledOnce();
  });

  it('flags 4xx SMTP response codes as retryable and 5xx as permanent', async () => {
    const { provider, transporter } = await initializedProvider();

    transporter.sendMail.mockRejectedValueOnce(
      Object.assign(new Error('mailbox busy'), { responseCode: 450 })
    );
    const transient = await provider.sendEmail(baseMessage(), 'tenant-1');
    expect(transient.metadata).toMatchObject({ retryable: true });

    transporter.sendMail.mockRejectedValueOnce(
      Object.assign(new Error('no such user'), { responseCode: 550 })
    );
    const permanent = await provider.sendEmail(baseMessage(), 'tenant-1');
    expect(permanent.metadata).toMatchObject({ retryable: false });
  });

  it('preserves native responseCode/response/command metadata on rejection (no AUTH payload)', async () => {
    const { provider, transporter } = await initializedProvider();
    transporter.sendMail.mockRejectedValueOnce(
      Object.assign(new Error('auth failed'), {
        code: 'EAUTH',
        responseCode: 535,
        command: 'AUTH',
        response: '535 5.7.8 Authentication credentials invalid',
      })
    );

    const result = await provider.sendEmail(baseMessage(), 'tenant-1');

    expect(result.success).toBe(false);
    expect(result.metadata).toMatchObject({
      errorCode: 'EAUTH',
      command: 'AUTH',
      responseCode: 535,
      status: 535,
      response: '535 5.7.8 Authentication credentials invalid',
    });
  });
});

describe('SMTPEmailProvider config validation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    createTransportMock.mockReturnValue(createTransporterMock());
  });

  it('rejects configs with missing required fields', async () => {
    const provider = new SMTPEmailProvider('smtp-test');

    // username/password are optional (unauthenticated relays); host/port/from remain required.
    await expect(provider.initialize({ host: 'smtp.example.com' })).rejects.toMatchObject({
      name: 'EmailProviderError',
      errorCode: 'INIT_FAILED'
    });
    await expect(provider.initialize({ host: 'smtp.example.com' })).rejects.toThrow(
      /Missing required SMTP configuration fields: port, from/
    );
  });

  it('omits AUTH when no credentials are supplied (unauthenticated relay)', async () => {
    const provider = new SMTPEmailProvider('smtp-noauth');
    const { username, password, ...noAuthConfig } = validConfig;
    await provider.initialize(noAuthConfig);

    expect(createTransportMock.mock.calls.at(-1)![0].auth).toBeUndefined();
  });

  it('sends AUTH when username and password are supplied', async () => {
    const provider = new SMTPEmailProvider('smtp-auth');
    await provider.initialize(validConfig);

    expect(createTransportMock.mock.calls.at(-1)![0].auth).toEqual({ user: 'mailer', pass: 'secret' });
  });

  it('rejects a username without a matching password', async () => {
    const provider = new SMTPEmailProvider('smtp-halfauth');
    const { password, ...halfAuthConfig } = validConfig;

    await expect(provider.initialize(halfAuthConfig)).rejects.toThrow(/username and password/i);
  });

  it('rejects invalid port numbers', async () => {
    const provider = new SMTPEmailProvider('smtp-test');

    await expect(
      provider.initialize({ ...validConfig, port: 'not-a-port' })
    ).rejects.toThrow(/Invalid SMTP port number/);
  });

  it('defaults secure to true for port 465 and false otherwise', async () => {
    const provider465 = new SMTPEmailProvider('smtp-465');
    await provider465.initialize({ ...validConfig, port: 465 });
    expect(createTransportMock.mock.calls.at(-1)![0].secure).toBe(true);

    const provider25 = new SMTPEmailProvider('smtp-25');
    await provider25.initialize({ ...validConfig, port: 25 });
    expect(createTransportMock.mock.calls.at(-1)![0].secure).toBe(false);
  });

  it('passes requireTLS through to the transport when enabled', async () => {
    const provider = new SMTPEmailProvider('smtp-tls');
    await provider.initialize({ ...validConfig, requireTLS: true, rejectUnauthorized: false });

    expect(createTransportMock.mock.calls.at(-1)![0]).toMatchObject({
      requireTLS: true,
      tls: { rejectUnauthorized: false }
    });
  });

  it('refuses to send before initialization', async () => {
    const provider = new SMTPEmailProvider('smtp-uninitialized');

    await expect(provider.sendEmail(baseMessage(), 'tenant-1')).rejects.toMatchObject({
      name: 'EmailProviderError',
      errorCode: 'NOT_INITIALIZED'
    });
  });
});

describe('SMTPEmailProvider on-wire Message-ID (Amazon SES relay)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  async function providerFor(host: string, response: string) {
    const transporter = createTransporterMock();
    transporter.sendMail.mockResolvedValue({
      messageId: '<generated-1@alga.test>',
      response,
      envelope: { from: 'noreply@alga.test', to: ['one@example.com'] }
    });
    createTransportMock.mockReturnValue(transporter);
    const provider = new SMTPEmailProvider('smtp-ses');
    await provider.initialize({ ...validConfig, host });
    return provider;
  }

  it('stores the SES-assigned id as rfcMessageId and keeps the generated id in metadata', async () => {
    const provider = await providerFor('email-smtp.us-east-1.amazonaws.com', '250 Ok 0100019abc-def-000000');

    const result = await provider.sendEmail(baseMessage(), 'tenant-1');

    expect(result.rfcMessageId).toBe('<0100019abc-def-000000@email.amazonses.com>');
    expect(result.metadata).toMatchObject({
      generatedRfcMessageId: '<generated-1@alga.test>',
      sesMessageId: '<0100019abc-def-000000@email.amazonses.com>'
    });
  });

  it('uses the regional SES domain outside us-east-1', async () => {
    const provider = await providerFor('email-smtp.eu-west-1.amazonaws.com', '250 Ok 0100019abc-def-000000');

    const result = await provider.sendEmail(baseMessage(), 'tenant-1');

    expect(result.rfcMessageId).toBe('<0100019abc-def-000000@eu-west-1.amazonses.com>');
  });

  it('keeps the generated id for non-SES hosts or unparsable responses', async () => {
    const other = await providerFor('smtp.example.com', '250 Ok 0100019abc-def-000000');
    expect((await other.sendEmail(baseMessage(), 'tenant-1')).rfcMessageId).toBe('<generated-1@alga.test>');

    const ses = await providerFor('email-smtp.us-east-1.amazonaws.com', '250 OK');
    expect((await ses.sendEmail(baseMessage(), 'tenant-1')).rfcMessageId).toBe('<generated-1@alga.test>');
  });
});
