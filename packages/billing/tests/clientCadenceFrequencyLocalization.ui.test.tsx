// @vitest-environment jsdom
//
// Cycle names and divergent-frequency prompts are translated.
//
// `ClientCadenceFrequencyIntent.message` is built in `shared/` so a REST 400
// and a server action can carry one sentence; it is English by construction. A
// screen that printed it, or that interpolated a raw `monthly` / `quarterly`
// token into a translated sentence, left English inside German copy. These
// tests resolve `t()` against the REAL German resources, so a key that lives in
// a namespace the hook does not read (the `billingCycles.cycles.*` keys exist
// only in `msp/invoicing`) falls back to its English `defaultValue` and fails.

import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const LOCALES_DIR = path.resolve(__dirname, '../../../server/public/locales');

function loadNamespace(locale: string, namespace: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, locale, `${namespace}.json`), 'utf8'));
}

const GERMAN: Record<string, Record<string, unknown>> = {
  'features/billing': loadNamespace('de', 'features/billing'),
  'msp/contracts': loadNamespace('de', 'msp/contracts'),
  'msp/billing': loadNamespace('de', 'msp/billing'),
};

function readKey(namespace: string, key: string): string | undefined {
  const resources = GERMAN[namespace];
  if (!resources) return undefined;
  let node: unknown = resources;
  for (const segment of key.split('.')) {
    if (typeof node !== 'object' || node === null) return undefined;
    node = (node as Record<string, unknown>)[segment];
  }
  return typeof node === 'string' ? node : undefined;
}

const interpolate = (template: string, options?: Record<string, unknown>) =>
  template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(options?.[name] ?? `{{${name}}}`));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: (namespace: string) => ({
    t: (key: string, options?: Record<string, unknown>) => {
      const translated = readKey(namespace, key);
      const template =
        translated ?? (typeof options?.defaultValue === 'string' ? options.defaultValue : key);
      return interpolate(template, options);
    },
    i18n: { language: 'de' },
  }),
}));

vi.mock('@alga-psa/ui/components/Label', () => ({
  Label: ({ children, ...rest }: any) => <label {...rest}>{children}</label>,
}));

vi.mock('@alga-psa/ui/components/RadioGroup', () => ({
  RadioGroup: ({ id, options }: any) => (
    <div data-testid={id}>
      {options.map((option: any) => (
        <span key={option.value}>{option.label}</span>
      ))}
    </div>
  ),
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  __esModule: true,
  default: ({ id, options, value }: any) => (
    <div data-testid={id} data-value={value}>
      {options.map((option: any) => (
        <span key={option.value}>{option.label}</span>
      ))}
    </div>
  ),
}));

import {
  ClientCadenceFrequencyNotice,
  useFormatClientBillingCycleLabel,
} from '../src/components/billing-dashboard/contracts/ClientCadenceFrequencyNotice';
import { ContractLineFrequencyResolution } from '../src/components/billing-dashboard/contracts/ContractLineFrequencyResolution';

/** Cadence words that must never survive into German copy. */
const ENGLISH_CADENCE_NAMES = [
  'weekly',
  'bi-weekly',
  'monthly',
  'quarterly',
  'semi-annually',
  'annually',
  'annual',
];

function expectNoEnglishCadenceName(text: string) {
  for (const name of ENGLISH_CADENCE_NAMES) {
    expect(text.toLowerCase()).not.toContain(name);
  }
}

function CycleLabelProbe({ cycle }: { cycle: string }) {
  const format = useFormatClientBillingCycleLabel();
  return <span data-testid="cycle-label">{format(cycle)}</span>;
}

describe('client-cadence frequency copy in German', () => {
  it.each([
    ['monthly', 'Monatlich'],
    ['quarterly', 'Vierteljährlich'],
    ['bi-weekly', 'Zweiwöchentlich'],
    ['semi-annually', 'Halbjährlich'],
    ['semi_annually', 'Halbjährlich'],
  ])('formats the %s client cycle from the namespace that has the keys', (cycle, expected) => {
    render(<CycleLabelProbe cycle={cycle} />);
    expect(screen.getByTestId('cycle-label').textContent).toBe(expected);
  });

  it('names the cycle in German in the follows-client-schedule notice', () => {
    const { container } = render(<ClientCadenceFrequencyNotice clientBillingCycle="monthly" />);
    expect(container.textContent).toContain('Positionen folgen dem Kundenabrechnungsplan (monatlich).');
    expectNoEnglishCadenceName(container.textContent ?? '');
  });

  it('translates the choice prompt and both options for a divergent line', () => {
    const { container } = render(
      <ContractLineFrequencyResolution
        lineId="line-1"
        cadenceOwner="client"
        storedBillingFrequency="quarterly"
        clientBillingCycle="monthly"
        onChange={() => undefined}
      />,
    );
    const text = container.textContent ?? '';
    // The shared English sentence must not reach the screen.
    expect(text).not.toContain('This line invoices on the client billing schedule');
    expect(text).toContain('Diese Position wird nach dem Kundenabrechnungsplan');
    expect(text).toContain('vierteljährlich');
    expectNoEnglishCadenceName(text);
  });

  it('translates the unsupported refusal, including the supported-options list', () => {
    const { container } = render(
      <ContractLineFrequencyResolution
        lineId="line-2"
        cadenceOwner="client"
        storedBillingFrequency="weekly"
        clientBillingCycle="monthly"
        onChange={() => undefined}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).not.toContain('cannot be billed here');
    expect(text).toContain('Eine Frequenz von wöchentlich kann hier nicht abgerechnet werden');
    // The supported contract-cadence options are named in German, not English.
    expect(text).toContain('monatlich, vierteljährlich, halbjährlich und jährlich');
    expectNoEnglishCadenceName(text);
  });

  it('offers German frequency options once the line is on the contract cadence', () => {
    const { container } = render(
      <ContractLineFrequencyResolution
        lineId="line-3"
        cadenceOwner="contract"
        storedBillingFrequency="quarterly"
        clientBillingCycle="monthly"
        onChange={() => undefined}
      />,
    );
    const text = container.textContent ?? '';
    expect(screen.getByTestId('contract-line-frequency-line-3').getAttribute('data-value')).toBe('quarterly');
    expect(text).toContain('Vierteljährlich');
    expectNoEnglishCadenceName(text);
  });
});
