/**
 * Tests for the Resend provider's request payload construction:
 * domain EmailMessage -> Resend API JSON (address formatting, cc/bcc,
 * reply_to, attachment base64 encoding, tags object -> array).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EmailMessage } from '@alga-psa/types';

const axiosCreateMock = vi.fn();

vi.mock('axios', () => {
  const axios = {
    create: (...args: unknown[]) => axiosCreateMock(...args),
    isAxiosError: (error: unknown) => Boolean((error as any)?.isAxiosError)
  };
  return { default: axios, ...axios };
});

import { ResendEmailProvider } from '../ResendEmailProvider';

let providerCounter = 0;

function createClientMock() {
  // Explicit arg signatures: vitest 4 types mock.calls from the implementation,
  // and zero-arg implementations make the call tuples unindexable.
  return {
    post: vi.fn(async (_url: string, _payload?: any): Promise<{ data: Record<string, unknown> }> => ({
      data: { id: 'resend-msg-1', from: 'a@b.c', to: ['x@y.z'], created_at: '2024-06-01T00:00:00.000Z' }
    })),
    get: vi.fn(async (_url?: string) => ({ data: { data: [] } }))
  };
}

async function initializedProvider() {
  const client = createClientMock();
  axiosCreateMock.mockReturnValue(client);
  // Unique providerId per test to avoid the static verification cache.
  const provider = new ResendEmailProvider(`resend-test-${++providerCounter}`);
  await provider.initialize({ apiKey: 're_test_key' });
  return { provider, client };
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

describe('ResendEmailProvider payload construction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('configures the axios client with the API key and base URL', async () => {
    await initializedProvider();

    expect(axiosCreateMock).toHaveBeenCalledWith({
      baseURL: 'https://api.resend.com',
      headers: {
        Authorization: 'Bearer re_test_key',
        'Content-Type': 'application/json'
      },
      timeout: 30000
    });
  });

  it.each([[429, true], [408, false]])('sends one POST and classifies HTTP %s in single-attempt mode', async (status, definitelyNotSent) => {
    const { provider, client } = await initializedProvider();
    client.post.mockRejectedValue({ response: { status } });
    await expect(provider.sendEmail(baseMessage({
      singleAttempt: true, from: { email: 'noreply@alga.test', name: 'Ops, East' },
    }))).rejects.toMatchObject({ metadata: { definitelyNotSent } });
    expect(client.post).toHaveBeenCalledOnce();
    expect(client.post).toHaveBeenCalledWith('/emails', expect.objectContaining({
      from: '"Ops, East" <noreply@alga.test>',
    }), { maxRedirects: 0 });
  });

  it.each([undefined, '', '  ', 123, '../domains'])('keeps a single-attempt response with unusable receipt %j ambiguous', async (id) => {
    const { provider, client } = await initializedProvider();
    client.get.mockClear();
    client.post.mockResolvedValueOnce({ data: { id } });

    const result = await provider.sendEmail(baseMessage({
      singleAttempt: true, headers: { 'Message-ID': '<issued@example.test>' },
    }));

    expect(result.success).toBe(false);
    expect(result.metadata?.definitelyNotSent).not.toBe(true);
    expect(result.rfcMessageId).toBeUndefined();
    expect(client.post).toHaveBeenCalledOnce();
    expect(client.get).not.toHaveBeenCalled();
  });

  it('preserves a single-attempt wire Message-ID without a receipt', async () => {
    const { provider, client } = await initializedProvider();
    client.get.mockClear();
    client.post.mockResolvedValueOnce({
      data: { message_id: '<real@resend.example.test>' },
    });

    expect(await provider.sendEmail(baseMessage({ singleAttempt: true }))).toMatchObject({
      success: true, rfcMessageId: '<real@resend.example.test>',
    });
    expect(client.post).toHaveBeenCalledOnce();
    expect(client.get).not.toHaveBeenCalled();
  });

  it('builds the exact /emails payload for a simple message', async () => {
    const { provider, client } = await initializedProvider();

    await provider.sendEmail(baseMessage());

    expect(client.post).toHaveBeenCalledTimes(1);
    const [url, payload] = client.post.mock.calls[0];
    expect(url).toBe('/emails');
    expect(payload).toEqual({
      from: 'AlgaPSA <noreply@alga.test>',
      to: ['one@example.com', 'two@example.com'],
      subject: 'Test subject',
      text: 'plain body',
      html: '<p>html body</p>'
    });
  });

  it('uses the bare email address when the from name is empty', async () => {
    const { provider, client } = await initializedProvider();

    await provider.sendEmail(baseMessage({ from: { email: 'noreply@alga.test' } }));

    expect(client.post.mock.calls[0][1].from).toBe('noreply@alga.test');
  });

  it.each(['Example MSP', 'Example MSP Portal'])(
    'serializes the %s display name in the From field',
    async (name) => {
      const { provider, client } = await initializedProvider();

      await provider.sendEmail(baseMessage({
        from: { email: 'notifications@example.test', name },
      }));

      expect(client.post.mock.calls[0][1].from)
        .toBe(`${name} <notifications@example.test>`);
    }
  );

  it('maps cc, bcc and replyTo into Resend fields', async () => {
    const { provider, client } = await initializedProvider();

    await provider.sendEmail(
      baseMessage({
        cc: [{ email: 'cc@example.com' }],
        bcc: [{ email: 'bcc@example.com' }],
        replyTo: { email: 'reply@example.com', name: 'Reply' }
      })
    );

    const payload = client.post.mock.calls[0][1];
    expect(payload.cc).toEqual(['cc@example.com']);
    expect(payload.bcc).toEqual(['bcc@example.com']);
    expect(payload.reply_to).toEqual(['reply@example.com']);
  });

  it('base64-encodes Buffer attachments and carries the content type', async () => {
    const { provider, client } = await initializedProvider();
    const content = Buffer.from('invoice-pdf-bytes');

    await provider.sendEmail(
      baseMessage({
        attachments: [{ filename: 'invoice.pdf', content, contentType: 'application/pdf' }]
      })
    );

    expect(client.post.mock.calls[0][1].attachments).toEqual([
      {
        filename: 'invoice.pdf',
        content: content.toString('base64'),
        content_type: 'application/pdf'
      }
    ]);
  });

  it('sends the brand logo as a content-id attachment the HTML can reference', async () => {
    const { provider, client } = await initializedProvider();
    const content = Buffer.from('logo-bytes');

    await provider.sendEmail(
      baseMessage({
        html: '<img data-alga-brand-logo src="cid:alga-brand-logo-wide"/>',
        attachments: [{
          filename: 'logo.png',
          content,
          contentType: 'image/png',
          cid: 'alga-brand-logo-wide',
        }]
      })
    );

    expect(client.post.mock.calls[0][1].attachments).toEqual([
      {
        filename: 'logo.png',
        content: content.toString('base64'),
        content_type: 'image/png',
        content_id: 'alga-brand-logo-wide'
      }
    ]);
  });

  it('converts the tags record into Resend name/value pairs and forwards headers', async () => {
    const { provider, client } = await initializedProvider();

    await provider.sendEmail(
      baseMessage({
        tags: { category: 'billing', tenant: 't1' },
        headers: { 'X-Custom': 'yes' }
      })
    );

    const payload = client.post.mock.calls[0][1];
    expect(payload.tags).toEqual([
      { name: 'category', value: 'billing' },
      { name: 'tenant', value: 't1' }
    ]);
    expect(payload.headers).toEqual({ 'X-Custom': 'yes' });
  });

  it('maps the Resend response onto a successful EmailSendResult', async () => {
    const { provider } = await initializedProvider();

    const result = await provider.sendEmail(baseMessage());

    expect(result).toMatchObject({
      success: true,
      messageId: 'resend-msg-1',
      providerMessageId: 'resend-msg-1',
      providerType: 'resend',
      sentAt: new Date('2024-06-01T00:00:00.000Z')
    });
  });

  it('rejects sends before initialize() with a non-retryable provider error', async () => {
    const provider = new ResendEmailProvider(`resend-test-${++providerCounter}`);

    await expect(provider.sendEmail(baseMessage())).rejects.toMatchObject({
      name: 'EmailProviderError',
      isRetryable: false
    });
  });
});
