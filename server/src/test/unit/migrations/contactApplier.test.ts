import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createContactAs: vi.fn(),
  replaceContactLocations: vi.fn(),
}));

vi.mock('@alga-psa/clients/models', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/clients/models')>()),
  replaceContactLocations: mocks.replaceContactLocations,
}));

// The actor lookup is the only tenantDb read this applier makes; the double hands back the run's user row.
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  tenantDb: (trx: any) => ({ table: (name: string) => trx(name) }),
}));

vi.mock('@alga-psa/shared/models/contactCreateCommand', () => ({
  createContactAs: mocks.createContactAs,
}));

import { ContactMigrationApplier } from '../../../lib/migrations/appliers/entityAppliers';
import { ApplierContext } from '../../../lib/migrations/appliers/context';
import { ContactModel } from '@alga-psa/shared/models/contactModel';

const base = { package_record_id: 'p1', source_record_id: 's1', external_identifier_namespace: 'ns' };
const record = { ...base, first_name: 'Ada', last_name: 'Lovelace', email: 'ada@example.com' };

/** A trx whose `users` lookup returns the run's actor row (or nothing). */
function trxWithUser(row: { user_id: string; user_type: string } | undefined) {
  const first = vi.fn(async () => row);
  const trx = vi.fn(() => ({ where: vi.fn(() => ({ first })) }));
  return { trx: Object.assign(trx, { _first: first }) as any, first };
}

function context(overrides: Record<string, unknown> = {}) {
  const ctx = new ApplierContext('tenant-1', 'job-1', 1, 'user-1', { defaultClientId: 'client-1' } as any, {} as any);
  return Object.assign(ctx, overrides);
}

describe('ContactMigrationApplier', () => {
  beforeEach(() => {
    mocks.createContactAs.mockReset();
    mocks.createContactAs.mockResolvedValue({ contact_name_id: 'contact-1' });
    mocks.replaceContactLocations.mockReset();
  });

  it('preserves the resolved location and both typed phone numbers in the record transaction', async () => {
    const { trx } = trxWithUser({ user_id: 'user-1', user_type: 'internal' });
    const resolveReference = vi.fn(async () => 'location-1');
    await new ContactMigrationApplier().apply(trx, context({ resolveReference }), {
      ...record, location_package_record_id: 'source-location', phone: '+1 202 555 0100',
    }, { customFieldValues: { PhoneMobile: '+1 202 555 0101' } });
    expect(resolveReference).toHaveBeenCalledWith(trx, 'locations', 'source-location');
    const phones = mocks.createContactAs.mock.calls[0][1].input.phone_numbers;
    expect(phones).toEqual([
      { phone_number: '+1 202 555 0100', canonical_type: 'work', is_default: true },
      { phone_number: '+1 202 555 0101', canonical_type: 'mobile', is_default: false },
    ]);
    expect(ContactModel.validatePhoneNumbers(phones).valid).toBe(true);
    expect(mocks.replaceContactLocations).toHaveBeenCalledWith(trx, 'tenant-1', 'contact-1',
      [{ location_id: 'location-1', is_primary: true }], { createdBy: 'user-1' });
  });

  it.each(['PhoneMobile', 'phoneMobile', 'mobile_phone'])('makes %s the default when no primary phone exists', async key => {
    const { trx } = trxWithUser({ user_id: 'user-1', user_type: 'internal' });
    await new ContactMigrationApplier().apply(trx, context(), record,
      { customFieldValues: { [key]: '+1 202 555 0101' } });
    expect(mocks.createContactAs.mock.calls[0][1].input.phone_numbers).toEqual([
      { phone_number: '+1 202 555 0101', canonical_type: 'mobile', is_default: true },
    ]);
    expect(mocks.replaceContactLocations).not.toHaveBeenCalled();
  });

  it('imports the contact without an unresolved location, naming the lost site', async () => {
    const { trx } = trxWithUser({ user_id: 'user-1', user_type: 'internal' });
    const result = await new ContactMigrationApplier().apply(trx, context({ resolveReference: async () => null }),
      { ...record, location_package_record_id: 'missing' });
    expect(result).toMatchObject({ targetEntityType: 'contact', targetEntityId: 'contact-1' });
    expect(result.warnings).toEqual([
      JSON.stringify({ code: 'CONTACT_LOCATION_NOT_APPLIED', context: { locationId: 'missing' } }),
    ]);
    expect(mocks.createContactAs).toHaveBeenCalledTimes(1);
    expect(mocks.replaceContactLocations).not.toHaveBeenCalled();
  });

  it('propagates a cross-client location refusal so the record savepoint rolls back', async () => {
    const { trx } = trxWithUser({ user_id: 'user-1', user_type: 'internal' });
    mocks.replaceContactLocations.mockRejectedValue(new Error('Location does not belong to this contact’s client'));
    await expect(new ContactMigrationApplier().apply(trx, context({ resolveReference: async () => 'foreign-location' }),
      { ...record, location_package_record_id: 'source-location' })).rejects.toThrow('does not belong');
  });

  it('creates through the create command as the run user, which owns the single contact.created publish', async () => {
    const { trx } = trxWithUser({ user_id: 'user-1', user_type: 'internal' });
    const result = await new ContactMigrationApplier().apply(trx, context(), record);

    expect(result).toMatchObject({ targetEntityType: 'contact', targetEntityId: 'contact-1' });
    expect(mocks.createContactAs).toHaveBeenCalledTimes(1);
    const [, params] = mocks.createContactAs.mock.calls[0];
    expect(params.tenant).toBe('tenant-1');
    expect(params.actor).toMatchObject({ user_id: 'user-1', user_type: 'internal', tenant: 'tenant-1' });
    expect(params.input).toMatchObject({ full_name: 'Ada Lovelace', email: 'ada@example.com', client_id: 'client-1' });
    // The command's default publisher is the only one: no queueCreatedEvent override.
    expect(params.queueCreatedEvent).toBeUndefined();
  });

  it('loads the actor once per run, not once per record', async () => {
    const { trx, first } = trxWithUser({ user_id: 'user-1', user_type: 'internal' });
    const ctx = context();
    const applier = new ContactMigrationApplier();
    await applier.apply(trx, ctx, record);
    await applier.apply(trx, ctx, { ...record, email: 'b@example.com' });
    expect(first).toHaveBeenCalledTimes(1);
    expect(mocks.createContactAs).toHaveBeenCalledTimes(2);
  });

  it('a refused actor (no contact:create / client out of scope) rejects the record and writes no contact', async () => {
    mocks.createContactAs.mockRejectedValue(new Error('Permission denied: Cannot create contacts'));
    const { trx } = trxWithUser({ user_id: 'user-1', user_type: 'internal' });
    await expect(new ContactMigrationApplier().apply(trx, context(), record)).rejects.toThrow(
      'Permission denied: Cannot create contacts'
    );
    // Nothing resolved to a created id: the per-record savepoint rolls back and the failure outcome is recorded.
    expect(mocks.createContactAs).toHaveBeenCalledTimes(1);
  });

  it('a missing run user fails the record before the command runs', async () => {
    const { trx } = trxWithUser(undefined);
    await expect(new ContactMigrationApplier().apply(trx, context(), record)).rejects.toThrow(/actor user was not found/);
    expect(mocks.createContactAs).not.toHaveBeenCalled();
  });

  it('keeps its own pre-checks: name and email are required before the command is reached', async () => {
    const { trx } = trxWithUser({ user_id: 'user-1', user_type: 'internal' });
    await expect(
      new ContactMigrationApplier().apply(trx, context(), { ...record, first_name: '', last_name: '' })
    ).rejects.toThrow(/full name is required/);
    await expect(
      new ContactMigrationApplier().apply(trx, context(), { ...record, email: undefined })
    ).rejects.toThrow(/no email address/);
    expect(mocks.createContactAs).not.toHaveBeenCalled();
  });
});
