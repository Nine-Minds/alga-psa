import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EmailMessageDetails } from '../../../interfaces/inbound-email.interfaces';

const mocks = vi.hoisted(() => ({
  openDestination: vi.fn(),
  processArtifacts: vi.fn(),
}));

vi.mock('../ticketConversationInboundAdmission', () => ({
  openTicketConversationArtifactDestination: mocks.openDestination,
}));

vi.mock('../processInboundEmailArtifacts', () => ({
  processInboundEmailArtifactsBestEffort: mocks.processArtifacts,
}));

import { importConversationReplyFiles } from '../conversationReplyFiles';

function makeEmail(overrides: Partial<EmailMessageDetails> = {}): EmailMessageDetails {
  return {
    id: '<reply@vendor.example>',
    tenant: 'tenant-1',
    provider: 'imap',
    providerId: 'provider-1',
    receivedAt: '2027-01-02T00:00:00Z',
    from: { email: 'vendor@vendor.example' },
    to: [{ email: 'support@msp.example' }],
    subject: 'Re: vendor update',
    body: { text: 'Plain text' },
    ...overrides,
  };
}

describe('importConversationReplyFiles', () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  it('skips destination lookup when there are no attachments or html body', async () => {
    expect(await importConversationReplyFiles('tenant-1', 'provider-1', makeEmail(), false)).toBe(false);
    expect(mocks.openDestination).not.toHaveBeenCalled();
    expect(mocks.processArtifacts).not.toHaveBeenCalled();
  });

  it('abandons remaining pending files only when mayRetry is false', async () => {
    const abandon = vi.fn(async () => {});
    const pending = vi.fn(async () => ['att-1']);
    mocks.openDestination.mockResolvedValue({ pending, abandon });
    mocks.processArtifacts.mockResolvedValue(undefined);

    const emailData = makeEmail({
      attachments: [{ id: 'att-1', name: 'part.txt', contentType: 'text/plain', size: 12 }],
    });

    expect(await importConversationReplyFiles('tenant-1', 'provider-1', emailData, true)).toBe(true);
    expect(abandon).not.toHaveBeenCalled();

    expect(await importConversationReplyFiles('tenant-1', 'provider-1', emailData, false)).toBe(false);
    expect(abandon).toHaveBeenCalledWith(['att-1']);
  });

  it('never reaches processInboundEmailInApp or BlockNote conversion via runtime imports', () => {
    const entry = resolve(__dirname, '../conversationReplyFiles.ts');
    const visited = new Set<string>();
    const queue = [entry];

    while (queue.length > 0) {
      const file = queue.shift() as string;
      if (visited.has(file)) continue;
      visited.add(file);

      const source = readFileSync(file, 'utf8');
      const specifiers = Array.from(
        source.matchAll(/(?:^|\n)\s*(?:import|export)(?!\s+type\b)[^'";]*from\s*['"]([^'"]+)['"]/g),
        (match) => match[1]
      );

      for (const specifier of specifiers) {
        expect(specifier).not.toMatch(/processInboundEmailInApp$/);
        expect(specifier).not.toMatch(/@blocknote\//);
        expect(specifier).not.toMatch(/contentConversion$/);
        if (!specifier.startsWith('.')) continue;

        const candidate = resolve(dirname(file), specifier);
        const target = [`${candidate}.ts`, `${candidate}/index.ts`].find((path) => existsSync(path));
        if (target) queue.push(target);
      }
    }

    expect(visited.size).toBeGreaterThan(3);
  });
});
