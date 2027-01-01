import { describe, expect, it } from 'vitest';
import {
  normalizeContractBillingTiming,
  resolveResumedContractBillingTiming,
  resolveResumedLineBillingTiming,
} from './contractWizardBillingTiming';

describe('contractWizardBillingTiming', () => {
  describe('normalizeContractBillingTiming', () => {
    it('accepts valid timing values and normalizes absent or invalid values to null', () => {
      expect(normalizeContractBillingTiming('arrears')).toBe('arrears');
      expect(normalizeContractBillingTiming('advance')).toBe('advance');
      expect(normalizeContractBillingTiming(null)).toBeNull();
      expect(normalizeContractBillingTiming(undefined)).toBeNull();
      expect(normalizeContractBillingTiming('')).toBeNull();
      expect(normalizeContractBillingTiming('invalid')).toBeNull();
    });
  });

  describe('resolveResumedContractBillingTiming', () => {
    it('prefers persisted contract billing_timing over line-based inference', () => {
      expect(
        resolveResumedContractBillingTiming('advance', [
          { contract_line_type: 'Fixed', billing_timing: 'arrears' },
          { contract_line_type: 'Hourly', billing_timing: 'arrears' },
        ]),
      ).toBe('advance');

      expect(
        resolveResumedContractBillingTiming('arrears', [
          { contract_line_type: 'Fixed', billing_timing: 'advance' },
        ]),
      ).toBe('arrears');

      expect(resolveResumedContractBillingTiming('advance', [])).toBe('advance');
    });

    it('falls back to Fixed lines first when stored contract billing_timing is null or undefined', () => {
      expect(
        resolveResumedContractBillingTiming(null, [
          { contract_line_type: 'Hourly', billing_timing: 'arrears' },
          { contract_line_type: 'Usage', billing_timing: 'arrears' },
          { contract_line_type: 'Fixed', billing_timing: 'advance' },
          { contract_line_type: 'Fixed', billing_timing: 'arrears' },
        ]),
      ).toBe('advance');

      expect(
        resolveResumedContractBillingTiming(undefined, [
          { contract_line_type: 'Fixed', billing_timing: null },
          { contract_line_type: 'Fixed', billing_timing: 'advance' },
        ]),
      ).toBe('advance');
    });

    it('falls back to non-Fixed lines when no Fixed line carries a timing, else arrears', () => {
      expect(
        resolveResumedContractBillingTiming(null, [
          { contract_line_type: 'Hourly', billing_timing: 'arrears' },
        ]),
      ).toBe('arrears');

      expect(
        resolveResumedContractBillingTiming(null, [
          { contract_line_type: 'Usage', billing_timing: 'advance' },
        ]),
      ).toBe('advance');

      expect(resolveResumedContractBillingTiming(null, [])).toBe('arrears');
      expect(
        resolveResumedContractBillingTiming(undefined, [
          { contract_line_type: 'Fixed', billing_timing: null },
        ]),
      ).toBe('arrears');
    });
  });

  describe('resolveResumedLineBillingTiming', () => {
    it('returns undefined (inherit) when stored line timing matches contract default or is absent', () => {
      expect(resolveResumedLineBillingTiming('advance', 'advance')).toBeUndefined();
      expect(resolveResumedLineBillingTiming('arrears', 'arrears')).toBeUndefined();
      expect(resolveResumedLineBillingTiming(null, 'advance')).toBeUndefined();
      expect(resolveResumedLineBillingTiming(undefined, 'arrears')).toBeUndefined();
    });

    it('preserves explicit override when stored line timing differs from contract default', () => {
      expect(resolveResumedLineBillingTiming('arrears', 'advance')).toBe('arrears');
      expect(resolveResumedLineBillingTiming('advance', 'arrears')).toBe('advance');
    });
  });
});
