import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { BundledServiceRateNotAllowedError } from '@alga-psa/shared/billingClients/bundledServiceRateError';
import { contractWizardActionErrorFrom } from '../src/actions/contractWizardActionErrors';

describe('contractWizardActionErrorFrom', () => {
  it('converts missing currency pricing validation into a user-facing action error', () => {
    const message =
      'Cannot create contract in USD. The following services do not have USD pricing and no custom rate was entered: "Managed Service".';

    expect(contractWizardActionErrorFrom(new Error(message))).toEqual({
      actionError: message,
    });
  });

  it('leaves unknown errors unmapped so action callers rethrow them', () => {
    const unknown = new Error('Unexpected recurring period failure');
    const convertOrThrow = (error: unknown) => {
      const expected = contractWizardActionErrorFrom(error);
      if (expected) return expected;
      throw error;
    };

    expect(() => convertOrThrow(unknown)).toThrow(unknown);
  });

  // ContractWizard is a client component and runs this mapper in the browser.
  // `bundledServiceRateRule` imports `@alga-psa/db`, which fails `next build` for
  // the whole app when it reaches the client bundle.
  it('maps the bundled-rate refusal through a module that imports nothing', () => {
    const read = (rel: string) => readFileSync(path.resolve(__dirname, rel), 'utf8');
    const mapper = read('../src/actions/contractWizardActionErrors.ts');
    expect(mapper).toMatch(/billingClients\/bundledServiceRateError['"]/);
    expect(mapper).not.toMatch(/bundledServiceRateRule|@alga-psa\/db/);
    expect(read('../../../shared/billingClients/bundledServiceRateError.ts')).not.toMatch(/^import\s|\sfrom\s+['"]/m);

    expect(contractWizardActionErrorFrom(new BundledServiceRateNotAllowedError('Managed Workstation'))).toMatchObject({
      actionError: expect.stringContaining('Managed Workstation'),
    });
  });
});
