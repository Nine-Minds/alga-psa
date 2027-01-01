// @vitest-environment node
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BoardFieldRuleError } from '@alga-psa/shared/lib/tickets/boardFieldRules';
import { TeamAssignmentError } from '@alga-psa/shared/services/tickets/teamAssignmentCore';
import { describeTicketRowError } from './ticketImportMessages';

const LOCALES = path.resolve(__dirname, '../../../../../server/public/locales');
const at = (pack: any, key: string) => key.split('.').reduce((value, part) => value?.[part], pack);

describe('what a refused ticket row says', () => {
  it('keeps the key and the names of a board field rule', () => {
    const problem = { field: 'priority_id' as const, message: 'English', messageKey: 'features/tickets:errors.ticket.x', messageParams: { priority: 'High' } };
    expect(describeTicketRowError(new BoardFieldRuleError(problem))).toEqual({ text: 'English', key: problem.messageKey, params: { priority: 'High' } });
  });

  it('names what it knows, and leaves anything else to the engine, which logs it', () => {
    const key = (error: unknown) => describeTicketRowError(error)?.key;
    expect(key(new Error('Permission denied: Cannot create ticket'))).toBe('common:recordsImport.rowNotPermitted');
    expect(key(new TeamAssignmentError('team_not_found'))).toBe('features/tickets:errors.action.teamNotFound');
    expect(key(Object.assign(new Error('x'), { code: '23503' }))).toBe('features/tickets:errors.import.referenceMissing');
    expect(key(Object.assign(new Error('x'), { code: '22001' }))).toBe('features/tickets:errors.import.invalidForField');
    // A deadlock is tried again, and an unknown error may quote SQL.
    expect(describeTicketRowError(Object.assign(new Error('deadlock'), { code: '40P01' }))).toBeNull();
    expect(describeTicketRowError(new Error('select * from secrets'))).toBeNull();
  });

  it('has every message in every language, with the same names in it', () => {
    const source = ['ticketImportMessages.ts', 'ticketImportReferences.ts', 'ticketRowImporter.ts']
      .map((file) => readFileSync(path.join(__dirname, file), 'utf8')).join('\n');
    const keys = [
      ...[...source.matchAll(/failRow\('(\w+)'/g)].map(([, key]) => `errors.import.${key}`),
      ...[...source.matchAll(/ticketMessage\('([\w.]+)'/g)].map(([, key]) => `errors.${key}`),
      ...[...source.matchAll(/'features\/tickets:([\w.]+)'/g)].map(([, key]) => key),
    ];
    expect(keys.length).toBeGreaterThan(20);
    const pack = (locale: string) => JSON.parse(readFileSync(path.join(LOCALES, locale, 'features/tickets.json'), 'utf8'));
    const names = (text: string) => (text.match(/{{\w+}}/g) ?? []).sort();
    const english = pack('en');
    for (const locale of readdirSync(LOCALES).filter((name) => /^[a-z]{2}$/.test(name))) {
      const translated = pack(locale);
      for (const key of keys) {
        expect(typeof at(translated, key), `${locale} ${key}`).toBe('string');
        expect(names(at(translated, key)), `${locale} ${key}`).toEqual(names(at(english, key)));
      }
    }
  });
});
