import { describe, expect, it } from 'vitest';

import {
  ClientCadenceFrequencyNotAllowedError,
  isClientCadenceFrequencyNotAllowedError,
  resolveClientCadenceFrequencyIntent,
  resolveCopiedClientCadenceFrequency,
} from '../../../shared/billingClients/clientCadenceFrequencyRule';
import { resolveConvertedContractCadence } from '../../../shared/billingClients/convertedRecurringLineCadence';
import { resolveRecurringAuthoringPolicy } from '../../../shared/billingClients/recurringAuthoringPolicy';
import { normalizeToMonthlyCents } from '../../../shared/billingClients/recurringMemberRate';

/**
 * The defect: a client-cadence line derives its service periods from the
 * client's billing cycle, so a quarterly 900.00 line on a monthly client bills
 * 900.00 EVERY MONTH while reports normalized it to 300.00. The rule below is
 * the single chokepoint every authoring path shares.
 */
describe('client-cadence billing frequency', () => {
  describe('resolveRecurringAuthoringPolicy', () => {
    it('normalizes a new client-cadence line with no authored frequency to the client cycle', () => {
      expect(resolveRecurringAuthoringPolicy({
        lineType: 'Fixed',
        cadenceOwner: 'client',
        clientBillingCycle: 'quarterly',
      }).billingFrequency).toBe('quarterly');
    });

    it('refuses an explicitly divergent frequency on a new client-cadence line', () => {
      expect(() => resolveRecurringAuthoringPolicy({
        lineType: 'Fixed',
        cadenceOwner: 'client',
        billingFrequency: 'quarterly',
        clientBillingCycle: 'monthly',
      })).toThrow(ClientCadenceFrequencyNotAllowedError);
    });

    it("names the client's cycle and the way out in the refusal", () => {
      try {
        resolveRecurringAuthoringPolicy({
          lineType: 'Fixed',
          cadenceOwner: 'client',
          billingFrequency: 'quarterly',
          clientBillingCycle: 'monthly',
        });
        throw new Error('expected a refusal');
      } catch (error) {
        expect(isClientCadenceFrequencyNotAllowedError(error)).toBe(true);
        const refusal = error as ClientCadenceFrequencyNotAllowedError;
        expect(refusal.message).toContain('monthly');
        expect(refusal.message).toContain('quarterly');
        expect(refusal.message).toContain("contract's own schedule");
        expect(refusal.statusCode).toBe(400);
      }
    });

    it('accepts an explicit frequency that already is the client cycle', () => {
      expect(resolveRecurringAuthoringPolicy({
        lineType: 'Fixed',
        cadenceOwner: 'client',
        billingFrequency: 'monthly',
        clientBillingCycle: 'monthly',
      }).billingFrequency).toBe('monthly');
    });

    it('honours an authored frequency under contract cadence', () => {
      expect(resolveRecurringAuthoringPolicy({
        lineType: 'Fixed',
        cadenceOwner: 'contract',
        billingFrequency: 'quarterly',
        clientBillingCycle: 'monthly',
      }).billingFrequency).toBe('quarterly');
    });

    it('passes a stored frequency through when there is no client cycle (templates)', () => {
      expect(resolveRecurringAuthoringPolicy({
        lineType: 'Fixed',
        cadenceOwner: 'client',
        fallbackBillingFrequency: 'quarterly',
      }).billingFrequency).toBe('quarterly');
    });

    describe('legacy mismatched lines stay editable (operator feedback #2)', () => {
      const legacy = {
        lineType: 'Fixed' as const,
        fallbackCadenceOwner: 'client' as const,
        fallbackBillingFrequency: 'quarterly',
        clientBillingCycle: 'monthly',
      };

      it('an edit that touches neither field keeps the stored frequency', () => {
        expect(resolveRecurringAuthoringPolicy(legacy).billingFrequency).toBe('quarterly');
      });

      it("the editor's real payload (stored cadence_owner repeated) still saves", () => {
        // ContractLines.tsx sends cadence_owner on every save.
        expect(resolveRecurringAuthoringPolicy({ ...legacy, cadenceOwner: 'client' }).billingFrequency)
          .toBe('quarterly');
      });

      it('an API body that repeats the stored frequency is not a change', () => {
        expect(resolveRecurringAuthoringPolicy({
          ...legacy,
          cadenceOwner: 'client',
          billingFrequency: 'quarterly',
        }).billingFrequency).toBe('quarterly');
      });

      it('setting a NEW divergent frequency is still refused', () => {
        expect(() => resolveRecurringAuthoringPolicy({
          ...legacy,
          billingFrequency: 'annually',
        })).toThrow(ClientCadenceFrequencyNotAllowedError);
      });

      it('resolving it to the client cycle is accepted', () => {
        expect(resolveRecurringAuthoringPolicy({
          ...legacy,
          billingFrequency: 'monthly',
        }).billingFrequency).toBe('monthly');
      });

      it('switching a divergent contract-cadence line onto the client schedule is refused', () => {
        expect(() => resolveRecurringAuthoringPolicy({
          lineType: 'Fixed',
          cadenceOwner: 'client',
          fallbackCadenceOwner: 'contract',
          fallbackBillingFrequency: 'quarterly',
          clientBillingCycle: 'monthly',
        })).toThrow(ClientCadenceFrequencyNotAllowedError);
      });

      it('…unless the request also states the client cycle (what the editor sends)', () => {
        expect(resolveRecurringAuthoringPolicy({
          lineType: 'Fixed',
          cadenceOwner: 'client',
          fallbackCadenceOwner: 'contract',
          billingFrequency: 'monthly',
          fallbackBillingFrequency: 'quarterly',
          clientBillingCycle: 'monthly',
        }).billingFrequency).toBe('monthly');
      });
    });

    it('folds semi_annually into semi-annually before comparing', () => {
      expect(resolveRecurringAuthoringPolicy({
        lineType: 'Fixed',
        cadenceOwner: 'client',
        billingFrequency: 'semi_annually',
        clientBillingCycle: 'semi-annually',
      }).billingFrequency).toBe('semi-annually');
    });
  });

  describe('resolveClientCadenceFrequencyIntent', () => {
    it('is already the client cycle when the frequencies agree', () => {
      expect(resolveClientCadenceFrequencyIntent({ authoredFrequency: 'monthly', clientCycle: 'monthly' }))
        .toEqual({ status: 'ok-client-cycle', billingFrequency: 'monthly' });
    });

    it('asks for a choice when contract cadence can schedule the authored frequency', () => {
      const intent = resolveClientCadenceFrequencyIntent({ authoredFrequency: 'quarterly', clientCycle: 'monthly' });
      expect(intent.status).toBe('choice-required');
      expect(intent).toMatchObject({ authoredFrequency: 'quarterly', clientCycle: 'monthly', contractCadenceSupported: true });
    });

    it.each(['weekly', 'bi-weekly'])('refuses %s, which contract cadence cannot schedule', (frequency) => {
      const intent = resolveClientCadenceFrequencyIntent({ authoredFrequency: frequency, clientCycle: 'monthly' });
      expect(intent.status).toBe('unsupported');
      expect(intent).toHaveProperty('message');
      const message = (intent as { message: string }).message;
      expect(message).toContain('monthly');
      expect(message).toContain('quarterly');
      expect(message).toContain('annual');
    });
  });

  describe('resolveCopiedClientCadenceFrequency (presets and templates)', () => {
    it("a source line stored cadence_owner='contract' copies through untouched", () => {
      expect(resolveCopiedClientCadenceFrequency({
        sourceCadenceOwner: 'contract',
        sourceBillingFrequency: 'quarterly',
        clientBillingCycle: 'monthly',
      })).toMatchObject({ cadence_owner: 'contract', billing_frequency: 'quarterly' });
    });

    it('a matching client-cadence copy takes the client cycle', () => {
      expect(resolveCopiedClientCadenceFrequency({
        sourceCadenceOwner: 'client',
        sourceBillingFrequency: 'monthly',
        clientBillingCycle: 'monthly',
      })).toMatchObject({ cadence_owner: 'client', billing_frequency: 'monthly' });
    });

    it('a divergent copy without a resolution is choice-required, never silent', () => {
      try {
        resolveCopiedClientCadenceFrequency({
          sourceCadenceOwner: 'client',
          sourceBillingFrequency: 'quarterly',
          clientBillingCycle: 'monthly',
        });
        throw new Error('expected a choice-required refusal');
      } catch (error) {
        const refusal = error as ClientCadenceFrequencyNotAllowedError;
        expect(isClientCadenceFrequencyNotAllowedError(error)).toBe(true);
        expect(refusal.choiceRequired).toBe(true);
        expect(refusal.details.resolutions).toEqual(['contract-cadence', 'client-period']);
      }
    });

    it('contract-cadence resolution keeps the authored frequency', () => {
      expect(resolveCopiedClientCadenceFrequency({
        sourceCadenceOwner: 'client',
        sourceBillingFrequency: 'quarterly',
        clientBillingCycle: 'monthly',
        resolution: 'contract-cadence',
      })).toMatchObject({ cadence_owner: 'contract', billing_frequency: 'quarterly' });
    });

    it('client-period resolution stores the client cycle', () => {
      expect(resolveCopiedClientCadenceFrequency({
        sourceCadenceOwner: 'client',
        sourceBillingFrequency: 'quarterly',
        clientBillingCycle: 'monthly',
        resolution: 'client-period',
      })).toMatchObject({ cadence_owner: 'client', billing_frequency: 'monthly' });
    });

    it('a weekly copy is refused outright, with no choice to offer', () => {
      const attempt = () => resolveCopiedClientCadenceFrequency({
        sourceCadenceOwner: 'client',
        sourceBillingFrequency: 'weekly',
        clientBillingCycle: 'monthly',
        resolution: 'contract-cadence',
      });
      expect(attempt).toThrow(ClientCadenceFrequencyNotAllowedError);
      try {
        attempt();
      } catch (error) {
        expect((error as ClientCadenceFrequencyNotAllowedError).choiceRequired).toBe(false);
      }
    });
  });

  describe('resolveConvertedContractCadence (quote conversion)', () => {
    const priced = (frequency: string) => ({ quotedBillingFrequency: frequency, pricedPerPeriod: true });
    const metered = (frequency: string) => ({ quotedBillingFrequency: frequency, pricedPerPeriod: false });

    it('keeps the client schedule, stating the cycle, when every price matches it', () => {
      expect(
        resolveConvertedContractCadence({ lines: [priced('monthly')], clientBillingCycle: 'monthly' }),
      ).toEqual({
        cadenceOwner: 'client',
        billingFrequencies: ['monthly'],
        headerBillingFrequency: 'monthly',
      });
    });

    it("routes a divergent supported price to the contract's own schedule so the quoted price holds", () => {
      expect(
        resolveConvertedContractCadence({ lines: [priced('quarterly')], clientBillingCycle: 'monthly' }),
      ).toEqual({
        cadenceOwner: 'contract',
        billingFrequencies: ['quarterly'],
        headerBillingFrequency: 'quarterly',
      });
    });

    it('gives a mixed quote ONE cadence owner, so the draft can be resumed', () => {
      // Monthly services plus an annual licence for a monthly client: per-line
      // decisions gave this contract mixed owners, which the wizard refuses.
      expect(
        resolveConvertedContractCadence({
          lines: [priced('monthly'), priced('annually')],
          clientBillingCycle: 'monthly',
        }),
      ).toEqual({
        cadenceOwner: 'contract',
        billingFrequencies: ['monthly', 'annually'],
        headerBillingFrequency: 'monthly',
      });
    });

    it('never moves the contract for an hourly or usage frequency, which carries no price', () => {
      expect(
        resolveConvertedContractCadence({
          lines: [priced('monthly'), metered('annually')],
          clientBillingCycle: 'monthly',
        }),
      ).toEqual({
        cadenceOwner: 'client',
        billingFrequencies: ['monthly', 'monthly'],
        headerBillingFrequency: 'monthly',
      });
    });

    it('invoices the metered lines on the client cycle length when the contract does move', () => {
      expect(
        resolveConvertedContractCadence({
          lines: [priced('quarterly'), metered('weekly')],
          clientBillingCycle: 'monthly',
        }),
      ).toEqual({
        cadenceOwner: 'contract',
        billingFrequencies: ['quarterly', 'monthly'],
        headerBillingFrequency: 'quarterly',
      });
    });

    it.each(['weekly', 'bi-weekly'])('refuses a divergent %s price, naming the cycle and the options', (frequency) => {
      try {
        resolveConvertedContractCadence({ lines: [priced(frequency)], clientBillingCycle: 'monthly' });
        throw new Error('expected a refusal');
      } catch (error) {
        expect(isClientCadenceFrequencyNotAllowedError(error)).toBe(true);
        expect((error as Error).message).toContain('monthly');
        expect((error as Error).message).toContain('semi-annually');
      }
    });

    it('refuses the move when the client cycle itself cannot be billed on the contract schedule', () => {
      // A weekly client plus a quarterly price: the quarterly line could move,
      // but the usage line's weekly invoicing could not follow it.
      try {
        resolveConvertedContractCadence({
          lines: [priced('quarterly'), metered('weekly')],
          clientBillingCycle: 'weekly',
        });
        throw new Error('expected a refusal');
      } catch (error) {
        expect(isClientCadenceFrequencyNotAllowedError(error)).toBe(true);
        expect((error as Error).message).toContain('weekly');
      }
    });

    it('leaves the quoted frequencies alone when the client cycle is unknown', () => {
      expect(
        resolveConvertedContractCadence({ lines: [priced('quarterly')], clientBillingCycle: null }),
      ).toEqual({
        cadenceOwner: 'client',
        billingFrequencies: ['quarterly'],
        headerBillingFrequency: 'quarterly',
      });
    });
  });

  describe('normalizeToMonthlyCents', () => {
    it('reads a bi-weekly client cycle as 26 periods a year', () => {
      expect(normalizeToMonthlyCents(10000, 'bi-weekly')).toBe(21667);
      expect(normalizeToMonthlyCents(10000, 'bi_weekly')).toBe(21667);
    });

    it('still reads the cadences it always did', () => {
      expect(normalizeToMonthlyCents(90000, 'quarterly')).toBe(30000);
      expect(normalizeToMonthlyCents(90000, 'monthly')).toBe(90000);
      expect(normalizeToMonthlyCents(120000, 'annually')).toBe(10000);
    });
  });
});
