import assert from 'node:assert/strict';
import test from 'node:test';
import { getRelevantScheduleHolidays, MAX_SCHEDULE_HOLIDAYS } from '@alga-psa/shared/utils/scheduleHolidayRead';

function predicateBuilder() {
  const groups = [];
  const add = (mode, predicate) => {
    const last = groups.at(-1);
    if (mode === 'or' && last) {
      last.mode = 'or';
      last.predicates.push(predicate);
    } else groups.push({ mode, predicates: [predicate] });
  };
  const compare = (column, operator, value) => row => {
    if (operator === '>=') return row[column] >= value;
    if (operator === '<=') return row[column] <= value;
    return row[column] === value;
  };
  const builder = {
    where(column, operator, value) {
      if (typeof column === 'function') {
        const child = predicateBuilder(); column.call(child);
        add('and', row => child.test(row));
      } else {
        if (arguments.length === 2) { value = operator; operator = '='; }
        add('and', compare(column, operator, value));
      }
      return builder;
    },
    andWhere(...args) { return builder.where(...args); },
    orWhere(column, operator, value) {
      if (typeof column === 'function') {
        const child = predicateBuilder(); column.call(child);
        add('or', row => child.test(row));
      } else {
        if (arguments.length === 2) { value = operator; operator = '='; }
        add('or', compare(column, operator, value));
      }
      return builder;
    },
    whereNull(column) { add('and', row => row[column] == null); return builder; },
    test(row) { return groups.every(group => group.mode === 'or'
      ? group.predicates.some(predicate => predicate(row))
      : group.predicates.every(predicate => predicate(row))); },
  };
  return builder;
}

function queryFor(rows) {
  const builder = predicateBuilder();
  let limit = Number.MAX_SAFE_INTEGER;
  let orderColumn;
  let orderDirection = 'asc';
  return Object.assign(builder, {
    orderBy(column, direction = 'asc') { orderColumn = column; orderDirection = direction; return this; },
    limit(value) { limit = value; return this; },
    select() { return this; },
    then(resolve, reject) {
      const selected = rows.filter(row => this.test(row));
      if (orderColumn) selected.sort((a, b) => String(a[orderColumn]).localeCompare(String(b[orderColumn])) * (orderDirection === 'desc' ? -1 : 1));
      return Promise.resolve(selected.slice(0, limit)).then(resolve, reject);
    },
  });
}

test('built holiday reader filters irrelevant one-time holidays before enforcing its cap', async () => {
  const start = new Date('2025-01-01T00:00:00.000Z');
  const end = new Date('2025-02-01T00:00:00.000Z');
  const irrelevant = Array.from({ length: MAX_SCHEDULE_HOLIDAYS + 1 }, (_, index) => ({
    holiday_id: `old-${index}`, schedule_id: null, is_recurring: false, holiday_date: '1990-01-01',
  }));
  const result = await getRelevantScheduleHolidays(queryFor([
    ...irrelevant,
    { holiday_id: 'recurring', schedule_id: null, is_recurring: true, holiday_date: '1980-01-01' },
    { holiday_id: 'in-range', schedule_id: null, is_recurring: false, holiday_date: '2025-01-15' },
  ]), start, end);
  assert.deepEqual(result.map(row => row.holiday_id), ['in-range', 'recurring']);
  await assert.rejects(
    getRelevantScheduleHolidays(queryFor(Array.from({ length: MAX_SCHEDULE_HOLIDAYS + 1 }, (_, index) => ({
      holiday_id: `current-${index}`, schedule_id: null, is_recurring: false, holiday_date: '2025-01-15',
    }))), start, end),
    /holiday results exceeded the work limit/i,
  );
});
