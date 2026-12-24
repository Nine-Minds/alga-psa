import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, any>;

const h = vi.hoisted(() => {
  const TENANT = 'a0000000-0000-4000-8000-00000000000a';
  const OTHER_TENANT = 'b0000000-0000-4000-8000-00000000000b';
  const ACTOR = 'u0000000-0000-4000-8000-000000000001';

  const dbState: Record<string, Row[]> = {};
  let insertCount = 0;
  let forUpdateCount = 0;

  const resetDb = () => {
    for (const key of Object.keys(dbState)) delete dbState[key];
    dbState.asset_checkout_settings = [];
    insertCount = 0;
    forUpdateCount = 0;
  };

  class QB {
    private readonly table: string;
    private wheres: Array<Record<string, any>> = [];

    constructor(table: string) {
      this.table = table;
    }

    private get rows(): Row[] {
      if (!dbState[this.table]) dbState[this.table] = [];
      return dbState[this.table];
    }

    where(arg1: any, arg2?: any) {
      if (typeof arg1 === 'string') {
        this.wheres.push({ [arg1]: arg2 });
      } else if (arg1 && typeof arg1 === 'object') {
        this.wheres.push({ ...arg1 });
      }
      return this;
    }

    forUpdate() {
      forUpdateCount += 1;
      return this;
    }

    private matches(row: Row): boolean {
      return this.wheres.every((w) => Object.entries(w).every(([k, v]) => row[k] === v));
    }

    async first() {
      const hit = this.rows.find((row) => this.matches(row));
      return hit ? { ...hit } : undefined;
    }

    insert(payload: Row | Row[]) {
      const items = Array.isArray(payload) ? payload : [payload];
      let conflictCols: string[] | null = null;
      let ignoreConflict = false;

      const execute = async () => {
        insertCount += 1;
        const inserted: Row[] = [];
        for (const item of items) {
          const exists =
            conflictCols &&
            this.rows.some((row) => conflictCols!.every((c) => row[c] === item[c]));
          if (exists && ignoreConflict) {
            continue;
          }
          const copy = { ...item };
          this.rows.push(copy);
          inserted.push({ ...copy });
        }
        return inserted;
      };

      const builder: any = {
        onConflict: (cols: string | string[]) => {
          conflictCols = Array.isArray(cols) ? cols : [cols];
          return {
            ignore: () => {
              ignoreConflict = true;
              return execute();
            },
          };
        },
        then: (resolve: any, reject: any) => execute().then(resolve, reject),
      };
      return builder;
    }

    update(patch: Row) {
      const execute = async () => {
        const updated: Row[] = [];
        for (const row of this.rows) {
          if (this.matches(row)) {
            Object.assign(row, patch);
            updated.push({ ...row });
          }
        }
        return updated;
      };
      return {
        returning: () => execute(),
        then: (resolve: any, reject: any) => execute().then(resolve, reject),
      };
    }
  }

  const knexMock: any = (table: string) => new QB(table);
  knexMock.isTransaction = false;

  return {
    TENANT,
    OTHER_TENANT,
    ACTOR,
    dbState,
    resetDb,
    knexMock,
    getInsertCount: () => insertCount,
    getForUpdateCount: () => forUpdateCount,
  };
});

vi.mock('@alga-psa/db', () => ({
  tenantDb: (conn: any, tenant: string) => ({
    table: (name: string) => conn(name).where({ tenant }),
  }),
  withTransaction: async (conn: any, fn: (trx: any) => Promise<any>) => fn(conn),
}));

import {
  AssetCheckoutSettingsValidationError,
  MAX_AGREEMENT_TEXT_LENGTH,
  MAX_DEFAULT_CHECKOUT_PERIOD_DAYS,
  MAX_REMINDER_LEAD_DAYS,
  NEW_TENANT_ASSET_CHECKOUT_SETTINGS_DEFAULTS,
  computeAgreementTextHash,
  computeDefaultExpectedCheckinAt,
  getAssetCheckoutSettings,
  isAssetCheckoutSettingsValidationError,
  updateAssetCheckoutSettings,
} from '../assetCheckoutSettingsModel';

describe('assetCheckoutSettingsModel (S27 / F016)', () => {
  beforeEach(() => {
    h.resetDb();
  });

  it('computes sha256:<hex> agreement hashes deterministically', () => {
    const text = 'I agree to return this equipment in working condition.';
    const expected = `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
    expect(computeAgreementTextHash(text)).toBe(expected);
    expect(computeAgreementTextHash('')).toBe(
      `sha256:${createHash('sha256').update('', 'utf8').digest('hex')}`,
    );
  });

  it('computes default expected check-in timestamps from checkedOutAt + defaultPeriodDays', () => {
    expect(computeDefaultExpectedCheckinAt('2026-12-01T10:00:00.000Z', null)).toBeNull();
    expect(computeDefaultExpectedCheckinAt('2026-12-01T10:00:00.000Z', 7)).toBe(
      '2026-12-08T10:00:00.000Z',
    );
    expect(computeDefaultExpectedCheckinAt(new Date('2026-12-01T10:00:00.000Z'), 30)).toBe(
      '2026-12-31T10:00:00.000Z',
    );
    expect(() => computeDefaultExpectedCheckinAt('2026-12-01T10:00:00.000Z', 0)).toThrow(
      AssetCheckoutSettingsValidationError,
    );
    expect(() => computeDefaultExpectedCheckinAt('not-a-date', 7)).toThrow(
      AssetCheckoutSettingsValidationError,
    );
  });

  it('getAssetCheckoutSettings is read-only safe and returns new-tenant defaults when no row exists', async () => {
    const settings = await getAssetCheckoutSettings(h.knexMock, h.TENANT);

    expect(h.getInsertCount()).toBe(0);
    expect(h.dbState.asset_checkout_settings).toHaveLength(0);
    expect(settings).toEqual({
      tenant: h.TENANT,
      ...NEW_TENANT_ASSET_CHECKOUT_SETTINGS_DEFAULTS,
      agreement_text_hash: computeAgreementTextHash(''),
      agreement_updated_at: null,
      updated_by: null,
      created_at: null,
      updated_at: null,
    });
  });

  it('updateAssetCheckoutSettings preserves existing-tenant defaults on partial update and locks row FOR UPDATE', async () => {
    // Seed an existing-tenant backfilled row (emails off)
    h.dbState.asset_checkout_settings.push({
      tenant: h.TENANT,
      default_checkout_period_days: null,
      reminder_lead_days: 3,
      default_requires_acceptance: false,
      email_holders_on_checkout: false,
      email_holders_on_checkin: false,
      notify_effective_holder: false,
      agreement_text: '',
      agreement_version: 1,
      agreement_updated_at: null,
      updated_by: null,
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-01T00:00:00.000Z',
    });

    const updated = await updateAssetCheckoutSettings(
      h.knexMock,
      h.TENANT,
      { default_checkout_period_days: 14, default_requires_acceptance: true },
      h.ACTOR,
    );

    expect(h.getForUpdateCount()).toBe(1);
    expect(updated.default_checkout_period_days).toBe(14);
    expect(updated.default_requires_acceptance).toBe(true);
    expect(updated.email_holders_on_checkout).toBe(false);
    expect(updated.email_holders_on_checkin).toBe(false);
    expect(updated.agreement_version).toBe(1);
    expect(updated.agreement_updated_at).toBeNull();
    expect(updated.updated_by).toBe(h.ACTOR);
  });

  it('increments agreement_version and sets agreement_updated_at ONLY when agreement_text changes', async () => {
    // First update on a new tenant: no agreement text change
    const v1 = await updateAssetCheckoutSettings(
      h.knexMock,
      h.TENANT,
      { default_checkout_period_days: 10 },
      h.ACTOR,
    );
    expect(v1.email_holders_on_checkout).toBe(true);
    expect(v1.email_holders_on_checkin).toBe(true);
    expect(v1.agreement_version).toBe(1);
    expect(v1.agreement_updated_at).toBeNull();

    // Saving the same empty agreement text must NOT increment version
    const v1Same = await updateAssetCheckoutSettings(
      h.knexMock,
      h.TENANT,
      { agreement_text: '' },
      h.ACTOR,
    );
    expect(v1Same.agreement_version).toBe(1);
    expect(v1Same.agreement_updated_at).toBeNull();

    // Changing agreement_text increments version to 2 and stamps agreement_updated_at
    const v2 = await updateAssetCheckoutSettings(
      h.knexMock,
      h.TENANT,
      { agreement_text: 'Policy v2 text' },
      h.ACTOR,
    );
    expect(v2.agreement_version).toBe(2);
    expect(v2.agreement_updated_at).not.toBeNull();
    expect(v2.agreement_text_hash).toBe(computeAgreementTextHash('Policy v2 text'));

    // Updating another field while passing identical agreement_text keeps version & timestamp
    const v2Unchanged = await updateAssetCheckoutSettings(
      h.knexMock,
      h.TENANT,
      { reminder_lead_days: 5, agreement_text: 'Policy v2 text' },
      h.ACTOR,
    );
    expect(v2Unchanged.agreement_version).toBe(2);
    expect(v2Unchanged.agreement_updated_at).toBe(v2.agreement_updated_at);
    expect(v2Unchanged.reminder_lead_days).toBe(5);

    // Whitespace-only difference is an exact string change and increments version to 3
    const v3 = await updateAssetCheckoutSettings(
      h.knexMock,
      h.TENANT,
      { agreement_text: 'Policy v2 text ' },
      h.ACTOR,
    );
    expect(v3.agreement_version).toBe(3);
    expect(v3.agreement_text_hash).toBe(computeAgreementTextHash('Policy v2 text '));
  });

  it('isolates settings by tenant', async () => {
    await updateAssetCheckoutSettings(
      h.knexMock,
      h.TENANT,
      { default_checkout_period_days: 21, agreement_text: 'Tenant A policy' },
      h.ACTOR,
    );

    const other = await getAssetCheckoutSettings(h.knexMock, h.OTHER_TENANT);
    expect(other.default_checkout_period_days).toBeNull();
    expect(other.agreement_text).toBe('');
    expect(other.agreement_version).toBe(1);
  });

  it('fails fast on invalid inputs', async () => {
    const invalidInputs: Array<Record<string, unknown>> = [
      { default_checkout_period_days: 0 },
      { default_checkout_period_days: -1 },
      { default_checkout_period_days: 1.5 },
      { default_checkout_period_days: MAX_DEFAULT_CHECKOUT_PERIOD_DAYS + 1 },
      { default_checkout_period_days: '14' },
      { reminder_lead_days: 0 },
      { reminder_lead_days: MAX_REMINDER_LEAD_DAYS + 1 },
      { reminder_lead_days: 2.5 },
      { default_requires_acceptance: 'yes' },
      { email_holders_on_checkout: 1 },
      { email_holders_on_checkin: null },
      { notify_effective_holder: 'false' },
      { agreement_text: 123 },
      { agreement_text: 'a'.repeat(MAX_AGREEMENT_TEXT_LENGTH + 1) },
    ];

    for (const input of invalidInputs) {
      let caught: unknown;
      try {
        await updateAssetCheckoutSettings(h.knexMock, h.TENANT, input as any, h.ACTOR);
      } catch (err) {
        caught = err;
      }
      expect(isAssetCheckoutSettingsValidationError(caught)).toBe(true);
    }

    expect(h.getInsertCount()).toBe(0);
  });
});
