import { describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { readdirSync } from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const invoiceEmail = require('../utils/templates/email/invoices/invoiceEmail.cjs');
const receipt = require('../utils/templates/email/invoices/invoiceReceiptEmail.cjs');
// Located by suffix: migration-lint R6 forces re-timestamping when a branch
// lags main, and the test must follow the file rather than pin its timestamp.
const migrationsDir = path.resolve(__dirname, '..');
const migrationFiles = readdirSync(migrationsDir).filter((f) => f.endsWith('_add_invoice_receipt_email_template.cjs'));
const migration = require(path.join(migrationsDir, migrationFiles[0] ?? 'missing_add_invoice_receipt_email_template.cjs'));

describe('invoice-receipt-email system template', () => {
  it('ships exactly one migration for the template', () => {
    expect(migrationFiles).toHaveLength(1);
  });

  it('is not stamped in the future (migration-filename lint parses the prefix as local time)', () => {
    const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?_/.exec(migrationFiles[0] ?? '');
    expect(m).not.toBeNull();
    const [, y, mo, d, h, mi, s] = m!;
    const stamped = new Date(+y, +mo - 1, +d, +h, +mi, +(s ?? 0));
    expect(stamped.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('covers every locale invoice-email has, with no payment call to action', () => {
    const langs = (t: any) => t.getTemplate().translations.map((x: any) => x.language).sort();
    expect(langs(receipt)).toEqual(langs(invoiceEmail));
    for (const t of receipt.getTemplate().translations) {
      expect(t.subject).toContain('{{invoice.number}}');
      expect(t.htmlContent).not.toContain('invoice.paymentUrl');
      expect(t.textContent).not.toContain('invoice.paymentUrl');
    }
  });

  it('migrates data-only: upserts on up, deletes only its own rows on down', async () => {
    const insert = vi.fn((_rows: { language_code: string }[]) => ({ onConflict: () => ({ merge: async () => undefined }) }));
    const del = vi.fn(async () => 1);
    const where = vi.fn(() => ({ del, first: async () => ({ id: 'subtype-1' }) }));
    const knex: any = vi.fn((table: string) => ({ insert, where }));
    knex.schema = undefined;

    await migration.up(knex);
    expect(insert).toHaveBeenCalledTimes(1);
    const [rows] = insert.mock.calls[0];
    const locales = ['en', ...Object.keys(require('../../../tools/i18n/locales.registry.json'))];
    expect(rows.map(row => row.language_code).sort()).toEqual(locales.sort());

    await migration.down(knex);
    expect(where).toHaveBeenLastCalledWith({ name: 'invoice-receipt-email' });
    expect(del).toHaveBeenCalled();
  });
});
