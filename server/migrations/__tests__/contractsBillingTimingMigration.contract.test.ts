import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '..');

function parseMigrationTimestampAsUtc(filename: string): Date {
  const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?_/.exec(filename);
  expect(match, `expected yyyymmddhhmm(ss) prefix on ${filename}`).not.toBeNull();
  const [, y, m, d, hh, mm, ss = '00'] = match!;
  return new Date(Date.UTC(Number(y), Number(m) - 1, Number(d), Number(hh), Number(mm), Number(ss)));
}

describe('contracts billing_timing migration pair', () => {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((name) => /^\d{12,14}_.*\.cjs$/.test(name))
    .sort();

  const addFile = files.find((name) => name.endsWith('_add_billing_timing_to_contracts.cjs'));
  const validateFile = files.find((name) => name.endsWith('_validate_contracts_billing_timing_check.cjs'));

  it('orders the add-column/NOT VALID migration before VALIDATE CONSTRAINT', () => {
    expect(addFile).toBeDefined();
    expect(validateFile).toBeDefined();
    expect(addFile! < validateFile!).toBe(true);
  });

  it('uses timestamps that are not in the future in UTC or local time', () => {
    const now = Date.now();
    for (const file of [addFile!, validateFile!]) {
      expect(parseMigrationTimestampAsUtc(file).getTime()).toBeLessThanOrEqual(now);
    }
  });

  it('adds nullable billing_timing with NOT VALID check and validates non-transactionally', () => {
    const addSource = readFileSync(path.join(MIGRATIONS_DIR, addFile!), 'utf8');
    const validateSource = readFileSync(path.join(MIGRATIONS_DIR, validateFile!), 'utf8');

    expect(addSource).toContain('ADD COLUMN IF NOT EXISTS billing_timing varchar(16)');
    expect(addSource).toContain('NOT VALID');
    expect(validateSource).toContain('exports.config = { transaction: false }');
    expect(validateSource).toContain('VALIDATE CONSTRAINT contracts_billing_timing_check');
  });
});
