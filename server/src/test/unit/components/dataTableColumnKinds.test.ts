import { describe, expect, it } from 'vitest';
import type { ColumnDefinition } from '@alga-psa/types';
import { getColumnKinds } from '@alga-psa/ui/components/dataTableColumnFit';
import { COLUMN_KINDS } from '@alga-psa/ui/components/dataTableColumnKinds';

const col = (dataIndex: string, extra: Partial<ColumnDefinition<any>> = {}) => (
  { title: dataIndex, dataIndex, ...extra } as ColumnDefinition<any>
);
const kindsOf = (...columns: ColumnDefinition<any>[]) => getColumnKinds(columns, ['Aktionen']);

describe('column kinds', () => {
  it('have limits in order, with the unmeasured width between them', () => {
    for (const [kind, { min, max, base }] of Object.entries(COLUMN_KINDS)) {
      expect(min, kind).toBeLessThanOrEqual(base);
      expect(base, kind).toBeLessThanOrEqual(max);
    }
  });

  it('give spare room to text, names first', () => {
    const growing = Object.entries(COLUMN_KINDS).filter(([, spec]) => spec.grow > 0).map(([kind, spec]) => [kind, spec.grow]);
    expect(Object.fromEntries(growing)).toEqual({ name: 3, longText: 2, text: 1, control: 1 });
  });

  it('are guessed from the usual ids only', () => {
    expect(kindsOf(col('checkbox'), col('title'), col('tags'), col('actions')))
      .toEqual(['selection', 'name', 'tags', 'actions']);
    // A field name says nothing reliable about what the column shows.
    expect(kindsOf(col('client_id'), col('created_at'), col('status'))).toEqual(['text', 'text', 'text']);
  });

  it('recognise a last column of row actions by its title in the current language', () => {
    const actions = col('category_id', { title: 'Aktionen', render: () => null });
    expect(kindsOf(col('name'), actions)).toEqual(['text', 'actions']);
    expect(kindsOf(actions, col('name'))).toEqual(['text', 'text']);
  });

  it('are what the column declares, whatever its id', () => {
    expect(kindsOf(col('title', { kind: 'longText' }), col('actions', { kind: 'status' }))).toEqual(['longText', 'status']);
  });
});
