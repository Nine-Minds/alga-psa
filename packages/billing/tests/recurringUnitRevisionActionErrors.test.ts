import { describe, expect, it } from 'vitest';
import { isActionMessageError } from '@alga-psa/ui/lib/errorHandling';
import {
  RecurringUnitRevisionError,
  isRecurringUnitRevisionError,
} from '../src/services/contractLineServiceConfigurationService';
import { contractLineActionErrorFrom } from '../src/lib/billing/contractLineUpdate';
import { contractLineServiceConfigActionErrorFrom } from '../src/actions/contractLineServiceConfigurationActionErrors';
import { contractLineServiceActionErrorFrom } from '../src/actions/contractLineServiceActionErrors';

const CONFLICT_MESSAGE =
  'Another change was created at this effective date by someone else. Reload the period and review the newer values before saving.';

const createCrossBundleError = (message: string) =>
  Object.assign(new Error(message), { name: 'RecurringUnitRevisionError' });

describe('RecurringUnitRevisionError action error mapping', () => {
  it('recognizes both direct instances and cross-bundle errors by name', () => {
    expect(isRecurringUnitRevisionError(new RecurringUnitRevisionError(CONFLICT_MESSAGE))).toBe(true);
    expect(isRecurringUnitRevisionError(createCrossBundleError(CONFLICT_MESSAGE))).toBe(true);
    expect(isRecurringUnitRevisionError({ name: 'RecurringUnitRevisionError', message: CONFLICT_MESSAGE })).toBe(true);
    expect(isRecurringUnitRevisionError(new Error(CONFLICT_MESSAGE))).toBe(false);
    expect(isRecurringUnitRevisionError(null)).toBe(false);
    expect(isRecurringUnitRevisionError(undefined)).toBe(false);
  });

  const mappers = [
    ['contractLineActionErrorFrom', contractLineActionErrorFrom],
    ['contractLineServiceConfigActionErrorFrom', contractLineServiceConfigActionErrorFrom],
    ['contractLineServiceActionErrorFrom', contractLineServiceActionErrorFrom],
  ] as const;

  it.each(mappers)(
    '%s maps RecurringUnitRevisionError (instanceof and cross-bundle name) to actionError(message)',
    (_name, mapError) => {
      for (const candidate of [
        new RecurringUnitRevisionError(CONFLICT_MESSAGE),
        createCrossBundleError(CONFLICT_MESSAGE),
        { name: 'RecurringUnitRevisionError', message: CONFLICT_MESSAGE },
      ]) {
        const mapped = mapError(candidate);
        expect(mapped).not.toBeNull();
        expect(isActionMessageError(mapped)).toBe(true);
        expect(mapped).toEqual({ actionError: CONFLICT_MESSAGE });
      }
    },
  );

  it.each(mappers)(
    '%s returns null for unmapped plain errors',
    (_name, mapError) => {
      expect(mapError(new Error('unexpected failure'))).toBeNull();
    },
  );
});
