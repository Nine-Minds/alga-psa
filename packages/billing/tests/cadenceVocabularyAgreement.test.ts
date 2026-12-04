import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';

import {
  CADENCE_SPELLING_ALIASES,
  canonicalCadenceName,
  canonicalCadenceSql,
  isSupportedContractCadenceFrequency,
} from '../../../shared/billingClients/clientCadenceFrequencyRule';
import { normalizeCadenceBillingCycle } from '../src/lib/cadenceVocabulary';

const read = (relative: string) => readFileSync(path.resolve(__dirname, relative), 'utf8');

/**
 * `contract_lines.billing_frequency` is free text, and three separate things
 * decide what a spelling of it means: the engine's eligibility list (which rows
 * get service periods at all), `cadenceVocabulary` (which canonical cycle the
 * materializer and the quote bands use) and `canonicalCadenceName` (which this
 * card's authoring rule, mismatch audit and monthly valuation use).
 *
 * When they disagree the result is never a loud failure. An `annual` line the
 * engine bills once a year looked "unsupported" to the rule; the same spelling
 * was valued as monthly revenue by the contract reports while the dashboard
 * divided it by twelve; a `semi-annual` intent was refused with a message
 * naming *semi-annually* as the supported alternative. So the agreement is
 * pinned here rather than left to each consumer.
 */
describe('cadence vocabulary agreement', () => {
  /** The spellings the contract-cadence sweep admits, read from the engine itself. */
  const engineEligibleSpellings = (): string[] => {
    const source = read('../src/actions/contractCadenceServicePeriodMaterialization.ts');
    const clause = /lower\(cl\.billing_frequency\) in \(([^)]+)\)/.exec(source);
    expect(clause, 'contract-cadence eligibility clause moved; update this test').not.toBeNull();
    return [...clause![1].matchAll(/'([^']+)'/g)].map((match) => match[1]);
  };

  it('every spelling the engine schedules is one the authoring rule supports', () => {
    const spellings = engineEligibleSpellings();
    // Guards the regex above against silently matching an empty list.
    expect(spellings).toContain('annual');
    expect(spellings).toContain('semiannually');
    for (const spelling of spellings) {
      expect(
        isSupportedContractCadenceFrequency(spelling),
        `the engine bills '${spelling}' but the authoring rule calls it unsupported`,
      ).toBe(true);
    }
  });

  it('both cadence vocabularies fold every spelling the same way', () => {
    const spellings = [
      ...Object.keys(CADENCE_SPELLING_ALIASES),
      'monthly',
      'quarterly',
      'semi-annually',
      'annually',
      ...engineEligibleSpellings(),
    ];
    for (const spelling of spellings) {
      const vocabulary = normalizeCadenceBillingCycle(spelling);
      // `cadenceVocabulary` answers null for a cadence the contract schedule
      // cannot materialize (bi-weekly); where it does name one, it must be the
      // same name the rule folds to.
      if (vocabulary === null) continue;
      expect(canonicalCadenceName(spelling), `disagreement on '${spelling}'`).toBe(vocabulary);
    }
  });

  it('a semi-annual intent is not refused by a message that offers semi-annually', () => {
    expect(canonicalCadenceName('semi-annual')).toBe('semi-annually');
    expect(isSupportedContractCadenceFrequency('semi-annual')).toBe(true);
  });

  it('the SQL fold is generated from the alias table, not written out again', () => {
    const sql = canonicalCadenceSql('cl.billing_frequency');
    for (const [alias, canonical] of Object.entries(CADENCE_SPELLING_ALIASES)) {
      expect(sql).toContain(`when '${alias}' then '${canonical}'`);
    }
    // One definition: the mismatch audit and the contract revenue reports both
    // call this helper instead of folding spellings by hand.
    expect(read('../../../shared/billingClients/clientCadenceLineFrequency.ts'))
      .toContain('canonicalCadenceSql');
    const builder = read('../../reporting/src/lib/reports/builders/QueryBuilder.ts');
    expect(builder).toContain('canonicalCadenceSql(effectiveFrequency)');
    expect(builder).not.toContain("'_', '-'");
  });
});
