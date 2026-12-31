import { describe, expect, it } from 'vitest';
import { isGermanColumnName, mapGermanColumns } from './germanColumnNames';

const nothing = () => null;
const contact = { company: 'client', first_name: 'first', last_name: 'last', full_name: 'full', email: 'email', phone: 'phone' } as const;

describe('German column names', () => {
  it('finds the fields whatever the case, the signs and the spelling of umlauts', () => {
    const headers = ['FIRMA', 'vorname', 'Nach-Name', 'Telefon-Nr.', 'Lieblingsfarbe'];
    expect(mapGermanColumns(headers, contact, nothing)).toEqual(['client', 'first', 'last', 'phone', null]);
    const address = { street: 'street', priority: 'priority' } as const;
    for (const headerRow of [['Straße', 'Priorität'], ['Strasse', 'Prioritaet'], ['STRASSE', 'Priorita\u0308t']]) {
      expect(mapGermanColumns(headerRow, address, nothing)).toEqual(['street', 'priority']);
    }
  });

  it('leaves what an English name already found, and does not give its field away again', () => {
    const known = (header: string) => (header === 'Phone' ? 'phone' : null);
    expect(mapGermanColumns(['Telefon', 'Phone', 'Firma'], contact, known)).toEqual([null, 'phone', 'client']);
  });

  it('gives a field to one column, by the order of the names and not of the file', () => {
    expect(mapGermanColumns(['Mobil', 'Telefon', 'Telefon'], contact, nothing)).toEqual([null, 'phone', null]);
    expect(mapGermanColumns(['Mobil'], contact, nothing)).toEqual(['phone']);
  });

  it('reads "Name" next to "Vorname" as the last name', () => {
    const known = (header: string) => (header === 'Name' ? 'full' : null);
    expect(mapGermanColumns(['Name', 'Vorname'], contact, known)).toEqual(['last', 'first']);
    expect(mapGermanColumns(['Name', 'Vorname', 'Nachname'], contact, known)).toEqual(['full', 'first', 'last']);
    expect(mapGermanColumns(['Name', 'Firma'], contact, known)).toEqual(['full', 'client']);
    // No field for a last name: better none than half a name in the field for the whole one.
    expect(mapGermanColumns(['Name', 'Vorname'], { full_name: 'full', last_name: null }, known)).toEqual([null, null]);
    // An import without people has nothing to do with this rule.
    expect(mapGermanColumns(['Name', 'Vorname'], { device: 'name' }, () => 'name')).toEqual(['name', 'name']);
  });

  it('does not list names that mean something else in English', () => {
    for (const name of ['Position', 'Organisation', 'Mail', 'Status', 'Name', 'Type', 'Tag', 'Notes']) {
      expect(isGermanColumnName(name)).toBe(false);
    }
    expect(isGermanColumnName('Firmenname')).toBe(true);
  });
});
