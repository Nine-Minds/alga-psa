import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('contract wizard cadence_owner wiring', () => {
  it('T106 and T231: client wizard actions thread cadence_owner and shared timing defaults through live-line writes and compatibility reads', () => {
    const source = readFileSync(
      resolve(__dirname, '../src/actions/contractWizardActions.ts'),
      'utf8'
    );

    expect(source).toContain("from '@shared/billingClients/recurringAuthoringPolicy';");
    expect(source).toContain('resolveRecurringAuthoringPolicy');
    expect(source.match(/const recurringAuthoringPolicy = resolveRecurringAuthoringPolicy\(/g)?.length).toBe(2);
    // `groupPolicy` / `usageLinePolicy` are the per-line-group resolutions the
    // client-cadence frequency rule needs: a line group states its own cadence
    // owner and frequency, and the contract-wide policy is only its fallback.
    // They write the same three columns, so they count here too.
    const policies = '(?:recurringAuthoringPolicy|fixedLinePolicy|arrearsOnlyLinePolicy|usageLinePolicy|groupPolicy)';
    expect(source.match(new RegExp(`billing_timing: ${policies}\\.billingTiming`, 'g'))?.length).toBeGreaterThanOrEqual(4);
    expect(source.match(new RegExp(`cadence_owner: ${policies}\\.cadenceOwner`, 'g'))?.length).toBeGreaterThanOrEqual(4);
    expect(source.match(new RegExp(`billing_cycle_alignment: ${policies}\\.billingCycleAlignment`, 'g'))?.length).toBeGreaterThanOrEqual(4);
    expect(source).toContain("let cadenceOwner: CadenceOwner = 'client';");
    expect(source).toContain('cadence_owner: cadenceOwner,');
  });

  it('threads cadence_owner and billing_timing through wizard defaults, per-line template clones, and fixed-fee UI copy', () => {
    const wizardSource = readFileSync(
      resolve(__dirname, '../src/components/billing-dashboard/contracts/ContractWizard.tsx'),
      'utf8'
    );
    const repositorySource = readFileSync(
      resolve(__dirname, '../src/repositories/contractLineRepository.ts'),
      'utf8'
    );
    const contractBasicsSource = readFileSync(
      resolve(
        __dirname,
        '../src/components/billing-dashboard/contracts/wizard-steps/ContractBasicsStep.tsx'
      ),
      'utf8'
    );
    const fixedFeeStepSource = readFileSync(
      resolve(
        __dirname,
        '../src/components/billing-dashboard/contracts/wizard-steps/FixedLineEditor.tsx'
      ),
      'utf8'
    );

    expect(wizardSource).toContain('cadence_owner: "client"');
    expect(wizardSource).toContain('billing_timing: "arrears"');
    // Template-derived contracts no longer flatten the template into one
    // wizard-wide cadence: each cloned line keeps its own template line's
    // cadence_owner/billing_timing, and the per-line view shows the same values.
    expect(wizardSource).not.toContain('snapshot.cadence_owner');
    expect(repositorySource).toContain('cadence_owner: templateRecurringStorage.cadence_owner,');
    expect(repositorySource).toContain('billing_timing: templateRecurringStorage.billing_timing,');
    expect(repositorySource).toContain('cadence_owner: recurring.cadence_owner,');
    expect(repositorySource).toContain('billing_timing: recurring.billing_timing,');
    expect(wizardSource).toContain('cadence_owner: wizardData.cadence_owner ?? "client"');
    expect(wizardSource).toContain('billing_timing: wizardData.billing_timing ?? "arrears"');
    expect(contractBasicsSource).toContain('Invoice on client billing schedule');
    expect(contractBasicsSource).toContain('Invoice on contract anniversary');
    expect(contractBasicsSource).toContain(
      'Sets the default cadence owner applied to recurring lines created in this wizard.'
    );
    expect(contractBasicsSource).toContain('Recurring Cadence Default');
    expect(contractBasicsSource).toContain(
      "const cadenceOwner = value as ContractWizardData['cadence_owner'];"
    );
    expect(fixedFeeStepSource).toContain("import { getRecurringAuthoringPreview } from '../recurringAuthoringPreview';");
    expect(fixedFeeStepSource).toContain('Recurring Preview Before Save');
    expect(fixedFeeStepSource).toContain('billingFrequency: effectiveFrequency');
    // Under client cadence the engine bills one CLIENT period at a time and
    // never reads the line's frequency, so the preview follows the client's
    // cycle there and the line's own frequency only under contract cadence.
    expect(fixedFeeStepSource).toContain('? (contract.client_billing_cycle ?? contract.billing_frequency)');
    expect(fixedFeeStepSource).toContain(': (line.billing_frequency ?? contract.billing_frequency);');
    expect(fixedFeeStepSource).toContain('recurringPreview.materializedPeriodsHeading');
    expect(fixedFeeStepSource).toContain('recurringPreview.materializedPeriods.map');
  });

  it('T062: wizard and template boundaries keep client cadence as an explicit product default while write helpers stay bridge-free', () => {
    const wizardSource = readFileSync(
      resolve(__dirname, '../src/components/billing-dashboard/contracts/ContractWizard.tsx'),
      'utf8'
    );
    const templateWizardSource = readFileSync(
      resolve(__dirname, '../src/components/billing-dashboard/contracts/template-wizard/TemplateWizard.tsx'),
      'utf8'
    );
    const actionsSource = readFileSync(
      resolve(__dirname, '../src/actions/contractWizardActions.ts'),
      'utf8'
    );
    const recurringAuthoringPolicySource = readFileSync(
      resolve(__dirname, '../../../shared/billingClients/recurringAuthoringPolicy.ts'),
      'utf8'
    );

    expect(wizardSource).toContain('cadence_owner: wizardData.cadence_owner ?? "client"');
    expect(templateWizardSource).toContain("cadence_owner: wizardData.cadence_owner ?? 'client'");
    expect(actionsSource).toContain('defaultCadenceOwner: DEFAULT_RECURRING_AUTHORING_CADENCE_OWNER');
    expect(recurringAuthoringPolicySource).toContain('defaultCadenceOwner?: CadenceOwner | null;');
    expect(recurringAuthoringPolicySource).toContain('?? input.defaultCadenceOwner;');
    expect(recurringAuthoringPolicySource).toContain('Recurring authoring requires an explicit cadence owner or a stored cadence owner to reuse.');
  });
});
