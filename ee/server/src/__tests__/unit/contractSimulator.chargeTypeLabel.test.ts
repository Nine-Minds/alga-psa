import { describe, expect, it } from 'vitest';
import type { TFunction } from 'i18next';
import en from '../../../../../server/public/locales/en/msp/contracts.json';
import { chargeTypeLabel } from '../../components/billing/simulator/chargeTypeLabel';

const labels: Record<string, string> = en.contractSimulator.invoiceDetail.chargeTypes;

// Every charge_type the simulator and the invoice replay can put on a line.
const CHARGE_TYPES = [
  'fixed', 'time', 'hourly', 'usage', 'bucket', 'product', 'license',
  'prepaid_block', 'block_draw', 'one_time', 'discount', 'adjustment',
];

describe('chargeTypeLabel', () => {
  it.each(CHARGE_TYPES)('translates %s, with the shipped English text as fallback', (chargeType) => {
    const used: string[] = [];
    const t = ((key: string, options: { defaultValue: string }) => {
      const name = key.split('.').pop()!;
      expect(labels[name]).toBe(options.defaultValue);
      used.push(name);
      return `translated ${name}`;
    }) as unknown as TFunction;

    expect(chargeTypeLabel(chargeType, t)).toMatch(/^translated /);
    expect(used).toHaveLength(1);
  });

  it('shows an unknown type as readable text', () => {
    expect(chargeTypeLabel('some_new_type', (() => '') as unknown as TFunction)).toBe('Some new type');
  });
});
