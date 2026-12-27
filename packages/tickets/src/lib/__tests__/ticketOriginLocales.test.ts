import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('ticket origin locale keys', () => {
  it('T060: English common locale includes ticket origin keys for internal/client_portal/inbound_email/api/other', () => {
    const localePath = path.resolve(
      __dirname,
      '../../../../../server/public/locales/en/common.json'
    );
    const locale = JSON.parse(fs.readFileSync(localePath, 'utf8'));

    expect(locale?.tickets?.origin?.internal).toBe('Created internally');
    expect(locale?.tickets?.origin?.clientPortal).toBe('Created via client portal');
    expect(locale?.tickets?.origin?.inboundEmail).toBe('Created via inbound email');
    expect(locale?.tickets?.origin?.api).toBe('Created via API');
    expect(locale?.tickets?.origin?.other).toBe('Created via other');
  });

  it('T061: English clientPortal locale includes ticket origin keys for internal/client_portal/inbound_email/api/other', () => {
    // Client-portal ticket origin labels moved from clientPortal.json to the
    // shared tickets feature namespace (top-level `origin`).
    const localePath = path.resolve(
      __dirname,
      '../../../../../server/public/locales/en/features/tickets.json'
    );
    const locale = JSON.parse(fs.readFileSync(localePath, 'utf8'));

    expect(locale?.origin?.internal).toBe('Created internally');
    expect(locale?.origin?.clientPortal).toBe('Created via client portal');
    expect(locale?.origin?.inboundEmail).toBe('Created via inbound email');
    expect(locale?.origin?.api).toBe('Created via API');
    expect(locale?.origin?.other).toBe('Created via other');
  });
});
