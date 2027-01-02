import { beforeEach, describe, expect, it, vi } from 'vitest';

const queries: Array<{ table: string; whereRaw: unknown[][]; where: unknown[][] }> = [];
const results: Record<string, unknown> = {};

vi.mock('@alga-psa/db', () => ({
  getConnection: vi.fn(),
  withSavepoint: vi.fn(),
  tenantDb: (_conn: unknown, tenant: string) => ({
    table: (table: string) => {
      const record = { table, whereRaw: [] as unknown[][], where: [] as unknown[][] };
      queries.push(record);
      const chain: any = {
        leftJoin: () => chain,
        join: () => chain,
        whereRaw: (...args: unknown[]) => { record.whereRaw.push(args); return chain; },
        where: (...args: unknown[]) => { record.where.push(args); return chain; },
        orderBy: () => chain,
        first: async () => results[table.split(' ')[0]] ?? null,
      };
      // The tenant scope comes from the facade, as in production.
      record.where.push(['tenant', tenant]);
      return chain;
    },
  }),
}));

import {
  EmailOwnershipError,
  describeContactEmailConflict,
  isEmailOwnershipError,
  resolveContactEmailOwnership,
} from '../contactEmailOwnership';

const row = (over: Record<string, unknown> = {}) => ({
  contact_name_id: 'c1',
  client_id: 'cl1',
  full_name: 'Jane Doe',
  is_inactive: false,
  client_name: 'Acme',
  ...over,
});

describe('resolveContactEmailOwnership (query order)', () => {
  beforeEach(() => {
    queries.length = 0;
    for (const key of Object.keys(results)) delete results[key];
  });

  it('answers from the primary email without consulting additional addresses when both would match', async () => {
    results.contacts = row();
    results.contact_additional_email_addresses = row({ contact_name_id: 'c2' });

    const owner = await resolveContactEmailOwnership('t1', '  Jane@Acme.TEST ', {} as any);

    expect(owner).toMatchObject({ kind: 'primary', email: 'jane@acme.test', contactNameId: 'c1', clientName: 'Acme' });
    expect(queries.map((q) => q.table)).toEqual(['contacts as c']);
    // Normalised: trimmed and lower-cased before it reaches SQL.
    expect(queries[0].whereRaw[0]).toEqual(['lower(c.email) = ?', ['jane@acme.test']]);
  });

  it('falls through to additional addresses, scoped to the tenant, when no primary matches', async () => {
    results.contact_additional_email_addresses = row({ contact_name_id: 'c2', client_id: null, client_name: null });

    const owner = await resolveContactEmailOwnership('t1', 'x@y.test', {} as any);

    expect(owner).toEqual({
      kind: 'additional',
      email: 'x@y.test',
      contactNameId: 'c2',
      clientId: null,
      fullName: 'Jane Doe',
      clientName: null,
      isInactive: false,
    });
    expect(queries.map((q) => q.table)).toEqual(['contacts as c', 'contact_additional_email_addresses as cea']);
    expect(queries.every((q) => q.where.some((w) => w[0] === 'tenant' && w[1] === 't1'))).toBe(true);
  });

  it('returns null, and runs no query, for a blank email', async () => {
    await expect(resolveContactEmailOwnership('t1', '   ', {} as any)).resolves.toBeNull();
    expect(queries).toHaveLength(0);
  });
});

describe('EmailOwnershipError and describeContactEmailConflict', () => {
  const t = (key: string, params: Record<string, string> = {}) => `${key}|${JSON.stringify(params)}`;
  const owner = { kind: 'primary' as const, email: 'jane@acme.test', contactNameId: 'c1', clientId: 'cl1', fullName: 'Jane Doe', clientName: 'Acme', isInactive: false };

  it('keeps the EMAIL_EXISTS prefix and generic text while carrying the owner', () => {
    const error = new EmailOwnershipError(owner);
    expect(error.message).toBe('EMAIL_EXISTS: A contact with this email address already exists in the system');
    expect(error.conflict).toBe(owner);
    expect(isEmailOwnershipError(error)).toBe(true);
    expect(isEmailOwnershipError(new Error('EMAIL_EXISTS: x'))).toBe(false);
  });

  it('recognises a structurally identical error from another copy of the module', () => {
    const foreign = Object.assign(new Error('EMAIL_EXISTS: x'), { name: 'EmailOwnershipError', conflict: owner });
    expect(isEmailOwnershipError(foreign)).toBe(true);
  });

  it('names contact and client when the caller can see them', () => {
    expect(describeContactEmailConflict(owner, true, t)).toBe('errors.contact.emailConflict.named|{"name":"Jane Doe","client":"Acme"}');
  });

  it('says the generic in-use text and names nothing when the caller cannot see the owner', () => {
    const text = describeContactEmailConflict(owner, false, t);
    expect(text).toBe('errors.contact.emailInUse|{}');
    expect(text).not.toContain('Jane');
    expect(text).not.toContain('Acme');
  });

  it('uses the additional-email and inactive wordings, and redaction beats both', () => {
    expect(describeContactEmailConflict({ ...owner, kind: 'additional' }, true, t)).toContain('additionalAtClient');
    expect(describeContactEmailConflict({ ...owner, isInactive: true }, true, t)).toContain('inactiveAtClient');
    expect(describeContactEmailConflict({ ...owner, clientId: null, clientName: null }, true, t)).toContain('namedNoClient');
    expect(describeContactEmailConflict({ ...owner, kind: 'additional' }, false, t)).toContain('emailInUse');
    expect(describeContactEmailConflict({ ...owner, isInactive: true }, false, t)).toContain('emailInUse');
  });

  it('states both facts for an inactive contact holding the address as an additional email, with and without a client', () => {
    const inactiveAdditional = { ...owner, kind: 'additional' as const, isInactive: true };
    expect(describeContactEmailConflict(inactiveAdditional, true, t)).toBe(
      'errors.contact.emailConflict.additionalInactiveAtClient|{"name":"Jane Doe","client":"Acme"}',
    );
    expect(describeContactEmailConflict({ ...inactiveAdditional, clientId: null, clientName: null }, true, t)).toBe(
      'errors.contact.emailConflict.additionalInactive|{"name":"Jane Doe"}',
    );
  });

  it('renders real sentences that say "additional" and "inactive" together (en locale)', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const en = JSON.parse(readFileSync(resolve(__dirname, '../../../server/public/locales/en/msp/contacts.json'), 'utf8'));
    const keys = en.errors.contact.emailConflict as Record<string, string>;
    const render = (key: string, params: Record<string, string> = {}) =>
      (key.split('.').reduce((node: any, part) => node?.[part], en) as string).replace(/{{(\w+)}}/g, (_, p) => params[p]);
    const inactiveAdditional = { ...owner, kind: 'additional' as const, isInactive: true };

    expect(describeContactEmailConflict(inactiveAdditional, true, render)).toBe(
      'This email address is already an additional email address on Jane Doe at Acme, an inactive contact. Reactivate that contact instead.',
    );
    expect(describeContactEmailConflict({ ...inactiveAdditional, clientId: null, clientName: null }, true, render)).toBe(
      'This email address is already an additional email address on Jane Doe, an inactive contact. Reactivate that contact instead.',
    );
    expect(keys.additionalInactive).toBeDefined();
  });

  it('has every emailConflict sentence in every locale', async () => {
    const { readdirSync, readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const root = resolve(__dirname, '../../../server/public/locales');
    const read = (l: string) => JSON.parse(readFileSync(resolve(root, l, 'msp/contacts.json'), 'utf8')).errors.contact.emailConflict;
    const expected = Object.keys(read('en')).sort();
    expect(expected).toEqual(expect.arrayContaining(['additionalInactive', 'additionalInactiveAtClient']));
    for (const locale of readdirSync(root)) expect(Object.keys(read(locale)).sort(), locale).toEqual(expected);
  });
});
