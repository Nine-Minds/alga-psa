import { describe, expect, it } from 'vitest';
import {
  fixedLineRepairDeferral,
  inEffectBefore,
  inEffectForPeriod,
  isRepairInEffect,
  repairBoundaries,
  repairDay,
  repairFirstPeriodStart,
  repairPeriodStart,
  selectRepairView,
} from './repairCutover';

describe('repair cutover', () => {
  it('applies from the first period that starts on or after the repair day', () => {
    expect(isRepairInEffect('2027-01-15', '2027-01-14')).toBe(false);
    expect(isRepairInEffect('2027-01-15', '2027-01-15')).toBe(true);
    expect(isRepairInEffect('2027-01-15', '2027-01-15T00:00:00Z')).toBe(true);
    expect(isRepairInEffect('2027-01-15', '2027-02-15')).toBe(true);
    // An open period that began before the repair keeps its old charges.
    expect(isRepairInEffect('2027-01-15', '2027-01-01')).toBe(false);
  });

  it('counts a row that was never repaired as always in effect', () => {
    expect(isRepairInEffect(null, '1999-01-01')).toBe(true);
    expect(isRepairInEffect(undefined, '1999-01-01')).toBe(true);
  });

  it('treats a repaired row that has not started as absent', () => {
    const rows = [{ id: 'a', repair_effective_from: null }, { id: 'b', repair_effective_from: '2027-01-15' }];
    expect(inEffectForPeriod(rows, '2027-01-01').map((row) => row.id)).toEqual(['a']);
    expect(inEffectForPeriod(rows, '2027-01-15').map((row) => row.id)).toEqual(['a', 'b']);
  });

  it('reads the day a date column or timestamp holds', () => {
    expect(repairDay('2027-01-15T23:59:59Z')).toBe('2027-01-15');
    expect(repairDay(new Date(2027, 0, 15))).toBe('2027-01-15');
    expect(repairDay(null)).toBeNull();
    expect(() => isRepairInEffect('2027-01-15', 'soon')).toThrow(/Invalid billing period start/);
  });

  it('builds the earlier views a snapshot needs, by repair day', () => {
    const rows = [
      { id: 'authored', repair_effective_from: null },
      { id: 'first', repair_effective_from: '2027-01-15' },
      { id: 'second', repair_effective_from: '2027-03-01' },
    ];
    expect(repairBoundaries(rows)).toEqual(['2027-01-15', '2027-03-01']);
    expect(inEffectBefore(rows, '2027-01-15').map((row) => row.id)).toEqual(['authored']);
    expect(inEffectBefore(rows, '2027-03-01').map((row) => row.id)).toEqual(['authored', 'first']);
    const views = repairBoundaries(rows).map((before) => ({ before, view: inEffectBefore(rows, before).length }));
    expect(selectRepairView(views, 99, '2027-01-01')).toBe(1);
    expect(selectRepairView(views, 99, '2027-02-01')).toBe(2);
    expect(selectRepairView(views, 99, '2027-03-01')).toBe(99);
    expect(selectRepairView(undefined, 99, '2027-01-01')).toBe(99);
  });

  it('uses the service period a charge covers, else the billing window', () => {
    expect(repairPeriodStart('2027-01-15T00:00:00Z', '2027-02-15')).toBe('2027-01-15');
    expect(repairPeriodStart(undefined, '2027-02-15')).toBe('2027-02-15');
  });

  it('finds the first period the repair applies to', () => {
    expect(repairFirstPeriodStart('2027-01-20', ['2027-01-15', '2027-02-15', '2027-03-15'], '2027-03-15')).toBe('2027-02-15');
    // No later period is materialized yet: the current one is the first.
    expect(repairFirstPeriodStart('2027-01-20', [], '2027-02-15')).toBe('2027-02-15');
  });

  describe('fixedLineRepairDeferral', () => {
    const repaired = { repair_effective_from: '2027-01-15' };
    it('defers a line whose only rows are repaired and not yet started', () => {
      expect(fixedLineRepairDeferral([repaired, { repair_effective_from: '2027-02-01' }], '2027-01-01')).toBe('2027-01-15');
    });
    it('bills from the start date on', () => {
      expect(fixedLineRepairDeferral([repaired], '2027-01-15')).toBeNull();
      expect(fixedLineRepairDeferral([repaired], '2027-02-01')).toBeNull();
    });
    it('never defers a line with a staff-authored or cleared marker row', () => {
      expect(fixedLineRepairDeferral([repaired, { repair_effective_from: null }], '2027-01-01')).toBeNull();
      expect(fixedLineRepairDeferral([repaired, {}], '2027-01-01')).toBeNull();
    });
    it('never defers a line without any configuration (genuine missing settings)', () => {
      expect(fixedLineRepairDeferral([], '2027-01-01')).toBeNull();
    });
  });
});
