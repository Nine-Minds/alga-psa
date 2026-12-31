import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const servicePath = resolve(__dirname, 'UserInvitationService.ts');
const source = readFileSync(servicePath, 'utf8');

function sectionBetween(startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);

  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);

  return source.slice(start, end);
}

describe('team invitation service validity contract', () => {
  it('computes the expiry in the database from the tenant\'s validity, on create and on resend', () => {
    const transactionalCreate = sectionBetween(
      'static async createInvitationWithTransaction',
      'static async verifyToken'
    );

    expect(transactionalCreate).toContain("trx.raw('now() + make_interval(days => ?)', [validityDays])");
    // Both paths write the same computed expiry, so the period the email states
    // and the period the row holds cannot drift apart on a resend.
    const expiryWrites = transactionalCreate.match(/expires_at: expiresAt,?/g) ?? [];
    expect(expiryWrites).toHaveLength(2);
    // The fixed 24-hour window the invitation used to promise is gone from the
    // whole service, not just from the create path.
    expect(source).not.toContain("interval '24 hours'");
  });

  it('takes the validity from its caller rather than resolving a setting itself', () => {
    // The action reads tenant_settings once, before the seat-lock transaction
    // opens, and hands the same number to the row and to the email.
    expect(source).toContain('validityDays: number');
    expect(source).not.toContain('resolveUserInvitationValidityDays');
  });
});
