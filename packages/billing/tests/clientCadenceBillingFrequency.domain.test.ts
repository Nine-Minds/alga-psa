import { describe, expect, it } from 'vitest';

import {
  ClientCadenceFrequencyNotAllowedError,
  isClientCadenceFrequencyNotAllowedError,
  resolveClientCadenceFrequencyIntent,
  resolveCopiedClientCadenceFrequency,
  resolveCopiedRecurringLineCadenceOwner,
  resolveCopiedRecurringLineIntent,
  resolveEffectiveContractCadence,
} from '../../../shared/billingClients/clientCadenceFrequencyRule';
import { resolveConvertedRecurringLineCadence } from '../../../shared/billingClients/convertedRecurringLineCadence';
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

    // The contract-cadence materializer schedules several spellings of the same
    // word ('annual' beside 'annually', 'semiannually' beside 'semi-annually'),
    // and the wizard submits the short ones. Refusing them would break
    // contract-anniversary cadence, which this card leaves alone.
    describe('live cadence spellings the engine does bill', () => {
      it.each(['annual', 'semiannually'])('accepts %s under contract cadence', (frequency) => {
        expect(resolveRecurringAuthoringPolicy({
          lineType: 'Fixed',
          cadenceOwner: 'contract',
          billingFrequency: frequency,
          clientBillingCycle: 'monthly',
        }).billingFrequency).toBe(frequency);
      });

      it('reads an annual line on an annually client as agreeing, not divergent', () => {
        expect(resolveRecurringAuthoringPolicy({
          lineType: 'Fixed',
          cadenceOwner: 'client',
          billingFrequency: 'annual',
          clientBillingCycle: 'annually',
        }).billingFrequency).toBe('annually');
      });

      it('still refuses a spelling contract cadence cannot schedule', () => {
        expect(() => resolveRecurringAuthoringPolicy({
          lineType: 'Fixed',
          cadenceOwner: 'contract',
          billingFrequency: 'weekly',
          clientBillingCycle: 'monthly',
        })).toThrow(ClientCadenceFrequencyNotAllowedError);
      });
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

    /**
     * Contract cadence materializes periods only for the frequencies it
     * supports. A weekly client's lines now store 'weekly', so moving one to
     * Contract anniversary with that value retired its client-cadence periods
     * and created none — the engine then refused the charge too.
     */
    describe('a frequency the contract schedule cannot materialize', () => {
      it.each(['weekly', 'bi-weekly'])('refuses a %s line moved onto the contract schedule', (frequency) => {
        expect(() => resolveRecurringAuthoringPolicy({
          lineType: 'Fixed',
          cadenceOwner: 'contract',
          fallbackCadenceOwner: 'client',
          fallbackBillingFrequency: frequency,
          clientBillingCycle: frequency,
        })).toThrow(ClientCadenceFrequencyNotAllowedError);
      });

      it('names the supported frequencies and the way out', () => {
        try {
          resolveRecurringAuthoringPolicy({
            lineType: 'Fixed',
            cadenceOwner: 'contract',
            fallbackCadenceOwner: 'client',
            fallbackBillingFrequency: 'weekly',
            clientBillingCycle: 'weekly',
          });
          throw new Error('expected a refusal');
        } catch (error) {
          expect(isClientCadenceFrequencyNotAllowedError(error)).toBe(true);
          const refusal = error as ClientCadenceFrequencyNotAllowedError;
          expect(refusal.authoredFrequency).toBe('weekly');
          expect(refusal.clientBillingCycle).toBe('weekly');
          // No choice to offer: contract cadence cannot schedule it at all.
          expect(refusal.contractCadenceSupported).toBe(false);
          expect(refusal.choiceRequired).toBe(false);
          expect(refusal.statusCode).toBe(400);
          expect(refusal.message).toContain('monthly, quarterly, semi-annually, and annual');
        }
      });

      it('accepts the move once a supported frequency is stated', () => {
        expect(resolveRecurringAuthoringPolicy({
          lineType: 'Fixed',
          cadenceOwner: 'contract',
          fallbackCadenceOwner: 'client',
          billingFrequency: 'quarterly',
          fallbackBillingFrequency: 'weekly',
          clientBillingCycle: 'weekly',
        }).billingFrequency).toBe('quarterly');
      });

      it('refuses an unsupported frequency authored on a new contract-cadence line', () => {
        expect(() => resolveRecurringAuthoringPolicy({
          lineType: 'Fixed',
          cadenceOwner: 'contract',
          billingFrequency: 'weekly',
          clientBillingCycle: 'monthly',
        })).toThrow(ClientCadenceFrequencyNotAllowedError);
      });

      it('leaves an untouched legacy contract-cadence row alone', () => {
        // Renaming or re-rating one of these must not be blocked, and the
        // stored frequency must not be rewritten behind the user's back.
        expect(resolveRecurringAuthoringPolicy({
          lineType: 'Fixed',
          cadenceOwner: 'contract',
          fallbackCadenceOwner: 'contract',
          fallbackBillingFrequency: 'weekly',
          clientBillingCycle: 'monthly',
        }).billingFrequency).toBe('weekly');
      });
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
    it('preserves an explicit contract-cadence choice even when the destination cycle matches', () => {
      expect(resolveCopiedClientCadenceFrequency({
        sourceCadenceOwner: 'client', sourceBillingFrequency: 'quarterly',
        clientBillingCycle: 'quarterly', resolution: 'contract-cadence',
      })).toMatchObject({ cadence_owner: 'contract', billing_frequency: 'quarterly' });
    });

    it('does not enable unsupported contract cadence via a matching client cycle', () => {
      expect(() => resolveCopiedClientCadenceFrequency({
        sourceCadenceOwner: 'client', sourceBillingFrequency: 'weekly',
        clientBillingCycle: 'weekly', resolution: 'contract-cadence',
      })).toThrow(/supports monthly, quarterly, semi-annually, and annual/);
    });

    it("a source line stored cadence_owner='contract' copies through untouched", () => {
      expect(resolveCopiedClientCadenceFrequency({
        sourceCadenceOwner: 'contract',
        sourceBillingFrequency: 'quarterly',
        clientBillingCycle: 'monthly',
      })).toMatchObject({ cadence_owner: 'contract', billing_frequency: 'quarterly' });
    });

    // A contract-owned source is honoured, but only for a frequency the
    // contract schedule can materialize: weekly generates no service periods,
    // so the copy would be a live line that never invoices.
    it('refuses a contract-cadence source the contract schedule cannot bill', () => {
      const attempt = () => resolveCopiedClientCadenceFrequency({
        sourceCadenceOwner: 'contract',
        sourceBillingFrequency: 'weekly',
        clientBillingCycle: 'monthly',
      });
      expect(attempt).toThrow(/supports monthly, quarterly, semi-annually, and annual/);
      try {
        attempt();
      } catch (error) {
        const refusal = error as ClientCadenceFrequencyNotAllowedError;
        expect(refusal.contractCadenceSupported).toBe(false);
        expect(refusal.choiceRequired).toBe(false);
      }
    });

    it('leaves a template-to-template copy to the template authoring rules', () => {
      expect(resolveCopiedClientCadenceFrequency({
        sourceCadenceOwner: 'contract',
        sourceBillingFrequency: 'weekly',
        clientBillingCycle: null,
      })).toMatchObject({ cadence_owner: 'contract', billing_frequency: 'weekly' });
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

  /**
   * The dialogs copy each selected source in its own transaction, so a refusal
   * first met inside the copy commits the sources before it and reports a
   * failure. The preflight has to agree with the copy on EVERY source, not just
   * the client-cadence ones.
   */
  describe('resolveCopiedRecurringLineIntent (preflight before the first write)', () => {
    const copyThrows = (source: { sourceCadenceOwner: string; sourceBillingFrequency: string }, cycle: string) => {
      try {
        resolveCopiedClientCadenceFrequency({ ...source, clientBillingCycle: cycle, resolution: 'client-period' });
        return false;
      } catch {
        return true;
      }
    };

    it.each([
      ['weekly', 'monthly'],
      ['bi-weekly', 'monthly'],
      // Equal to the client's cycle and still unbillable on the contract's own
      // schedule: comparing the two frequencies cannot find this one.
      ['weekly', 'weekly'],
    ])('refuses a contract-cadence %s source on a %s client, exactly as the copy does', (frequency, cycle) => {
      const source = { sourceCadenceOwner: 'contract', sourceBillingFrequency: frequency };
      expect(resolveCopiedRecurringLineIntent({ ...source, clientBillingCycle: cycle })).toMatchObject({
        status: 'unsupported', authoredFrequency: frequency, clientCycle: cycle, contractCadenceSupported: false,
      });
      expect(copyThrows(source, cycle)).toBe(true);
    });

    it.each(['monthly', 'quarterly', 'semi-annually', 'annually'])(
      'lets a contract-cadence %s source copy through untouched', (frequency) => {
        const source = { sourceCadenceOwner: 'contract', sourceBillingFrequency: frequency };
        expect(resolveCopiedRecurringLineIntent({ ...source, clientBillingCycle: 'monthly' }))
          .toMatchObject({ status: 'ok-client-cycle' });
        expect(copyThrows(source, 'monthly')).toBe(false);
      },
    );

    it('still asks the client-cadence question', () => {
      expect(resolveCopiedRecurringLineIntent({
        sourceCadenceOwner: 'client', sourceBillingFrequency: 'quarterly', clientBillingCycle: 'monthly',
      })).toMatchObject({ status: 'choice-required', authoredFrequency: 'quarterly', clientCycle: 'monthly' });
    });

    it('decides nothing for a template with no destination cycle', () => {
      expect(resolveCopiedRecurringLineIntent({
        sourceCadenceOwner: 'contract', sourceBillingFrequency: 'weekly', clientBillingCycle: null,
      })).toMatchObject({ status: 'ok-client-cycle' });
    });
  });

  /**
   * A dialog describes the selection while the divergent choice is still open,
   * which the throwing write path cannot answer. The two must never disagree
   * about the schedule a copy lands on: quick add said "lines follow the
   * client's billing schedule" for a quarterly preset the operator had just sent
   * to the contract's own schedule.
   */
  describe('resolveCopiedRecurringLineCadenceOwner (what a screen may claim)', () => {
    const storedOwner = (input: Parameters<typeof resolveCopiedClientCadenceFrequency>[0]) => {
      try {
        return resolveCopiedClientCadenceFrequency(input).cadence_owner;
      } catch {
        return 'refused';
      }
    };

    it.each([
      // A divergent client-cadence source: undecided until the user answers.
      [{ sourceCadenceOwner: 'client', sourceBillingFrequency: 'quarterly', clientBillingCycle: 'monthly' }, 'undecided'],
      [{ sourceCadenceOwner: 'client', sourceBillingFrequency: 'quarterly', clientBillingCycle: 'monthly', resolution: 'contract-cadence' as const }, 'contract'],
      [{ sourceCadenceOwner: 'client', sourceBillingFrequency: 'quarterly', clientBillingCycle: 'monthly', resolution: 'client-period' as const }, 'client'],
      // Matching frequency: the client's schedule, unless contract cadence was
      // asked for explicitly (which the copy honours too).
      [{ sourceCadenceOwner: 'client', sourceBillingFrequency: 'monthly', clientBillingCycle: 'monthly' }, 'client'],
      [{ sourceCadenceOwner: 'client', sourceBillingFrequency: 'monthly', clientBillingCycle: 'monthly', resolution: 'contract-cadence' as const }, 'contract'],
      // Stored on the contract's own schedule: never the client's.
      [{ sourceCadenceOwner: 'contract', sourceBillingFrequency: 'annually', clientBillingCycle: 'monthly' }, 'contract'],
      // Nothing can bill it: no schedule may be claimed for it.
      [{ sourceCadenceOwner: 'client', sourceBillingFrequency: 'weekly', clientBillingCycle: 'monthly' }, 'undecided'],
      [{ sourceCadenceOwner: 'contract', sourceBillingFrequency: 'weekly', clientBillingCycle: 'monthly' }, 'undecided'],
    ])('%o resolves to %s', (input, expected) => {
      expect(resolveCopiedRecurringLineCadenceOwner(input)).toBe(expected);
      // Where the write path can answer at all, it answers the same.
      const written = storedOwner(input);
      if (written !== 'refused') {
        expect(written).toBe(expected);
      } else {
        expect(expected).toBe('undecided');
      }
    });
  });

  describe('resolveConvertedRecurringLineCadence (quote conversion)', () => {
    const resolve = (frequency: string, cycle = 'monthly') => resolveConvertedRecurringLineCadence({
      quotedBillingFrequency: frequency, clientBillingCycle: cycle,
    });

    it('preserves matching siblings and honours every divergent item independently', () => {
      expect(['monthly', 'annually', 'quarterly'].map((frequency) => resolve(frequency))).toEqual([
        { cadence_owner: 'client', billing_frequency: 'monthly' },
        { cadence_owner: 'contract', billing_frequency: 'annually' },
        { cadence_owner: 'contract', billing_frequency: 'quarterly' },
      ]);
    });

    it('keeps a matching weekly item on the client schedule alongside a quarterly item', () => {
      expect(resolve('weekly', 'weekly')).toEqual({ cadence_owner: 'client', billing_frequency: 'weekly' });
      expect(resolve('quarterly', 'weekly')).toEqual({ cadence_owner: 'contract', billing_frequency: 'quarterly' });
    });

    it.each(['weekly', 'bi-weekly'])('refuses a divergent %s item, including metered items', (frequency) => {
      expect(() => resolve(frequency)).toThrow(ClientCadenceFrequencyNotAllowedError);
      expect(() => resolve(frequency)).toThrow(/monthly.*semi-annually/);
    });
  });

  it.each([undefined, 'semi_annually', 'semi-annually'])('keeps a stored alias byte-identical when echoed as %s', (billingFrequency) => {
    expect(resolveRecurringAuthoringPolicy({
      lineType: 'Fixed', cadenceOwner: 'client', fallbackCadenceOwner: 'client',
      fallbackBillingFrequency: 'semi_annually', billingFrequency, clientBillingCycle: 'monthly',
    }).billingFrequency).toBe('semi_annually');
  });

  /**
   * Quick add records the client's cycle on `contracts.billing_frequency`
   * because it authors client-cadence lines by default, so a quarterly 900.00
   * preset taken onto the contract's own schedule left the header and the
   * contract list advertising Monthly. The cadence comes from the lines.
   */
  describe('resolveEffectiveContractCadence', () => {
    it('states the contract-cadence frequency when that is the only line', () => {
      expect(resolveEffectiveContractCadence({
        contractCadenceFrequencies: ['quarterly'],
        hasClientCadenceLines: false,
        clientBillingCycle: 'monthly',
      })).toEqual({ status: 'single', cadence: 'quarterly', fromClientCycle: false });
    });

    it("states the client's cycle when every line follows it", () => {
      expect(resolveEffectiveContractCadence({
        contractCadenceFrequencies: [],
        hasClientCadenceLines: true,
        clientBillingCycle: 'bi-weekly',
      })).toEqual({ status: 'single', cadence: 'bi-weekly', fromClientCycle: true });
    });

    it('says mixed when a contract-cadence line disagrees with the client cycle', () => {
      expect(resolveEffectiveContractCadence({
        contractCadenceFrequencies: ['quarterly'],
        hasClientCadenceLines: true,
        clientBillingCycle: 'monthly',
      })).toEqual({ status: 'mixed' });
    });

    it('says mixed when two contract-cadence lines disagree', () => {
      expect(resolveEffectiveContractCadence({
        contractCadenceFrequencies: ['quarterly', 'annually'],
        hasClientCadenceLines: false,
        clientBillingCycle: 'monthly',
      })).toEqual({ status: 'mixed' });
    });

    it('agrees across spellings rather than calling them mixed', () => {
      expect(resolveEffectiveContractCadence({
        contractCadenceFrequencies: ['semi_annually'],
        hasClientCadenceLines: true,
        clientBillingCycle: 'semi-annually',
      })).toEqual({ status: 'single', cadence: 'semi-annually', fromClientCycle: true });
    });

    it('is unknown with no lines, so the reader keeps its stored fallback', () => {
      expect(resolveEffectiveContractCadence({
        contractCadenceFrequencies: [],
        hasClientCadenceLines: false,
        clientBillingCycle: 'monthly',
      })).toEqual({ status: 'unknown' });
    });

    it('is unknown while the client-cadence lines have no known cycle', () => {
      expect(resolveEffectiveContractCadence({
        contractCadenceFrequencies: ['quarterly'],
        hasClientCadenceLines: true,
        clientBillingCycle: null,
      })).toEqual({ status: 'unknown' });
    });
  });

  it.each([
    ['quarterly', 'contract'], ['monthly', 'client'],
  ])('uses the engine default for a null client cycle with %s quoted intent', (frequency, owner) => {
    expect(resolveConvertedRecurringLineCadence({ quotedBillingFrequency: frequency, clientBillingCycle: null }))
      .toEqual({ cadence_owner: owner, billing_frequency: frequency });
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
