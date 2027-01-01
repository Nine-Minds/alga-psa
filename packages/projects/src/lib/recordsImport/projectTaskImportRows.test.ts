// CSV "Estimated Hours" are hours; project_tasks.estimated_hours is BIGINT minutes. Without the conversion "16" lands as
// 16 minutes and "0.25" fails the insert outright.
import { describe, expect, it } from 'vitest';
import type { ITaskImportRow } from '@alga-psa/types';
import { groupRowsIntoPhases, parseImportDate, parseImportNumber, readImportRowValues, validatePhaseTaskImportDataWithReferenceData } from './projectTaskImportRows';

function row(overrides: Partial<ITaskImportRow>): ITaskImportRow {
  return { phase_name: 'Planning', task_name: 'Task', ...overrides };
}

describe('groupRowsIntoPhases estimated hours', () => {
  it('converts CSV hours into the minutes project_tasks stores', () => {
    const grouped = groupRowsIntoPhases(
      [
        row({ task_name: 'Whole hours', estimated_hours: '16' }),
        row({ task_name: 'Fractional hours', estimated_hours: '0.25' }),
        row({ task_name: 'Blank hours', estimated_hours: '' }),
        row({ task_name: 'Negative hours', estimated_hours: '-3' }),
        row({ task_name: 'Missing hours' }),
      ],
      {},
      {},
      {},
    );

    const byName = Object.fromEntries(
      grouped[0].tasks.map((task) => [task.task_name, task.estimated_hours]),
    );

    expect(byName['Whole hours']).toBe(960);
    expect(byName['Fractional hours']).toBe(15);
    expect(byName['Blank hours']).toBeNull();
    expect(byName['Negative hours']).toBeNull();
    expect(byName['Missing hours']).toBeNull();
  });
});

describe('groupRowsIntoPhases task dates', () => {
  it('reads start_date alongside due_date and drops a start after the due date', () => {
    const grouped = groupRowsIntoPhases(
      [
        row({ task_name: 'Both', start_date: '2026-10-05', due_date: '2026-10-09' }),
        row({ task_name: 'Start only', start_date: '10/05/2026' }),
        // What the exporter writes, so an export re-imports unchanged.
        row({ task_name: 'Exported', start_date: '2026-10-05T00:00:00.000Z', due_date: '2026-10-09T00:00:00.000Z' }),
        row({ task_name: 'Inverted', start_date: '2026-10-12', due_date: '2026-10-09' }),
        row({ task_name: 'Garbage', start_date: 'next week' }),
        row({ task_name: 'Neither' }),
      ],
      {},
      {},
      {},
    );
    const byName = Object.fromEntries(grouped[0].tasks.map((task) => [task.task_name, task]));

    expect(byName['Both'].start_date).toEqual(new Date('2026-10-05'));
    expect(byName['Both'].due_date).toEqual(new Date('2026-10-09'));
    expect(byName['Start only'].start_date).toEqual(new Date(2026, 9, 5));
    expect(byName['Start only'].due_date).toBeNull();
    expect(byName['Exported'].start_date).toEqual(new Date('2026-10-05T00:00:00.000Z'));
    expect(byName['Inverted'].start_date).toBeNull();
    expect(byName['Inverted'].due_date).toEqual(new Date('2026-10-09'));
    expect(byName['Garbage'].start_date).toBeNull();
    expect(byName['Neither'].start_date).toBeNull();
  });
});

describe('validatePhaseTaskImportDataWithReferenceData start_date', () => {
  const referenceData = {
    userLookup: {},
    priorityLookup: {},
    serviceLookup: {},
    statusLookup: {},
  } as any;

  it('warns about an unreadable start date and one that falls after the due date', () => {
    const response = validatePhaseTaskImportDataWithReferenceData(
      [
        row({ task_name: 'Fine', start_date: '2026-10-05', due_date: '2026-10-09' }),
        row({ task_name: 'Garbage', start_date: 'next week' }),
        row({ task_name: 'Inverted', start_date: '2026-10-12', due_date: '2026-10-09' }),
      ],
      referenceData,
    );
    const warnings = response.validationResults.map((result) => result.warnings.join(' | '));

    expect(warnings[0]).not.toMatch(/start_date/);
    expect(warnings[1]).toMatch(/Invalid date format for start_date/);
    expect(warnings[2]).toMatch(/is after due_date/);
    expect(response.validationResults.every((result) => result.isValid)).toBe(true);
  });
});

describe('numbers and dates as people type them', () => {
  const FORMATS = { semicolon: { delimiter: ';', decimalMark: 'comma' }, comma: { delimiter: ',', decimalMark: 'point' } } as const;

  it('never cuts a number short', () => {
    expect(['1.5', '2', '.5', '3.'].map(parseImportNumber)).toEqual([1.5, 2, 0.5, 3]);
    expect(['1,5', '8h', '1.2.3', 'abc'].map(parseImportNumber)).toEqual([null, null, null, null]);
  });

  it('reads a date with points as day.month.year, and refuses a day that does not exist', () => {
    expect(parseImportDate('03.04.2026')).toEqual(new Date('2026-04-03'));
    expect(parseImportDate('31.02.2026')).toBeNull();
    expect(parseImportDate('03.04.2026 2:30 PM')).toEqual(new Date(2026, 3, 3, 14, 30));
    expect(parseImportDate('03.04.2026 14:30:00.000')).toEqual(new Date(2026, 3, 3, 14, 30));
    expect(parseImportDate('03.04.2026 14:30+02:00')).toEqual(new Date('2026-04-03T12:30:00Z'));
    expect(parseImportDate('03.04.2026 2 PM')).toBeNull();
  });

  it('leaves out only the values with two meanings, and slash dates only in semicolon files', () => {
    const task = row({ task_name: 'T', estimated_hours: '1.234', start_date: '03/04/2026', due_date: '12-11-2026' });
    const semicolon = readImportRowValues(task, FORMATS.semicolon);
    expect(semicolon.row).toEqual(row({ task_name: 'T' }));
    expect(semicolon.ambiguous.map(({ field }) => field)).toEqual(['estimated_hours', 'start_date', 'due_date']);
    expect(readImportRowValues(task, FORMATS.comma)).toEqual({ row: task, ambiguous: [] });

    const clear = row({ task_name: 'T', estimated_hours: '1,5', start_date: '04/04/2026', due_date: '12/24/2026' });
    expect(readImportRowValues(clear, FORMATS.semicolon)).toEqual({ row: { ...clear, estimated_hours: '1.5' }, ambiguous: [] });
  });
});
