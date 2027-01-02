import { describe, expect, it } from 'vitest';
import { selectPreferredUsageRow, selectUsageConfigurations } from './contractLineServiceConfigPolicy';

const authored = { id: 'authored', configuration_type: 'Usage', usage_pool_only: false };
const poolOnly = { id: 'pool', configuration_type: 'Usage', usage_pool_only: true };
const hourly = { id: 'hourly', configuration_type: 'Hourly' };

describe('selectPreferredUsageRow', () => {
  it.each([
    ['authored first', [authored, poolOnly]],
    ['authored last', [poolOnly, authored]],
  ])('prefers the authored row when it sorts %s', (_label, rows) => {
    expect(selectPreferredUsageRow(rows, (row) => row)?.id).toBe('authored');
  });

  it('takes the last of rows with the same coverage semantics and ignores other types', () => {
    const later = { ...authored, id: 'later' };
    expect(selectPreferredUsageRow([authored, later, hourly], (row) => row)?.id).toBe('later');
    expect(selectPreferredUsageRow([hourly], (row) => row)).toBeUndefined();
  });

  it('is what selectUsageConfigurations applies per service', () => {
    const wrap = (row: typeof authored, serviceId = 's') => ({ serviceId, baseConfig: row, typeConfig: {} });
    const rows = [wrap(poolOnly), wrap(authored), wrap(poolOnly, 'other')];
    const selected = selectUsageConfigurations(rows);
    expect(selected.get('s')).toBe(rows[1]);
    expect(selected.get('other')).toBe(rows[2]);
  });
});
