/**
 * Both hourly terms are integer columns (contract_lines.minimum_billable_time /
 * round_up_to_nearest). The REST schemas accepted any number, so a fractional
 * value reached the write and Postgres refused it with "invalid input syntax
 * for type integer". Whole minutes are now a schema rule, with 0 still valid
 * ("no minimum" / "no rounding") as the contract UI allows.
 */
import { describe, expect, it } from 'vitest';
import {
  createContractLineSchema,
  updateContractLineSchema,
} from '../../../lib/api/schemas/contractLineSchemas';

const baseLine = {
  contract_line_name: 'Time and materials',
  billing_frequency: 'monthly',
  contract_line_type: 'Hourly',
};

describe('contract line API hourly minimum / rounding bounds', () => {
  it('accepts whole minutes, 0 included', () => {
    for (const terms of [
      { minimum_billable_time: 0, round_up_to_nearest: 0 },
      { minimum_billable_time: 30, round_up_to_nearest: 10 },
    ]) {
      expect(createContractLineSchema.safeParse({ ...baseLine, ...terms }).success).toBe(true);
      expect(updateContractLineSchema.safeParse(terms).success).toBe(true);
    }
  });

  it('refuses a fractional minimum or rounding on create and update', () => {
    for (const terms of [
      { minimum_billable_time: 7.5 },
      { round_up_to_nearest: 7.5 },
    ]) {
      const created = createContractLineSchema.safeParse({ ...baseLine, ...terms });
      expect(created.success).toBe(false);
      const updated = updateContractLineSchema.safeParse(terms);
      expect(updated.success).toBe(false);
      expect(
        updated.success ? '' : updated.error.issues.map((issue) => issue.message).join(' '),
      ).toMatch(/whole number of minutes/);
    }
  });

  it('still refuses negative minutes', () => {
    expect(updateContractLineSchema.safeParse({ minimum_billable_time: -1 }).success).toBe(false);
    expect(updateContractLineSchema.safeParse({ round_up_to_nearest: -1 }).success).toBe(false);
  });
});
