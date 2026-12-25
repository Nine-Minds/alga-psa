/**
 * Column names that German programs and spreadsheets use, for the imports that propose a column mapping: Settings and
 * the clients, contacts, tickets and project tasks windows. Each import says which of its fields a meaning belongs to.
 *
 * Only names that cannot mean something else in English are listed, so that a file with English columns keeps its result.
 * That is why "Position", "Organisation" and "Mail" are missing. The first name of a list wins when a file has several.
 */
const NAMES = {
  company: ['Firma', 'Firmenname', 'Unternehmen', 'Unternehmensname', 'Kunde', 'Kundenname'],
  first_name: ['Vorname'],
  last_name: ['Nachname', 'Familienname', 'Zuname'],
  full_name: ['Vollständiger Name', 'Vor- und Nachname', 'Vorname Nachname', 'Name Vorname', 'Ansprechpartner', 'Kontaktname'],
  contact: ['Kontakt', 'Kontaktperson', 'Melder', 'Anforderer'],
  email: ['E-Mail', 'E-Mail-Adresse', 'Mailadresse'],
  phone: ['Telefon', 'Telefonnummer', 'Telefon-Nr.', 'Tel.', 'Tel.-Nr.', 'Rufnummer', 'Telefon geschäftlich', 'Festnetz', 'Mobil', 'Mobiltelefon', 'Mobilnummer', 'Handy', 'Handynummer'],
  phone_extension: ['Durchwahl'],
  job_title: ['Berufsbezeichnung', 'Stellenbezeichnung', 'Funktion', 'Rolle'],
  website: ['Webseite', 'Internetseite', 'Internetadresse', 'Webadresse'],
  street: ['Straße', 'Straße und Hausnummer', 'Straße Nr.', 'Anschrift', 'Adresse'],
  street_extra: ['Adresszusatz', 'Zusatz'],
  postal_code: ['PLZ', 'Postleitzahl'],
  city: ['Ort', 'Stadt', 'Wohnort'],
  region: ['Bundesland', 'Kanton'],
  country: ['Land'],
  country_code: ['Ländercode', 'Länderkürzel', 'Länderkennzeichen'],
  site: ['Standort', 'Standortname', 'Niederlassung', 'Filiale'],
  notes: ['Notizen', 'Notiz', 'Bemerkung', 'Bemerkungen', 'Anmerkung', 'Anmerkungen'],
  tags: ['Schlagwörter', 'Schlagworte', 'Stichwörter', 'Stichworte'],
  customer_since: ['Kunde seit'],
  subject: ['Betreff', 'Titel', 'Tickettitel'],
  description: ['Beschreibung', 'Fehlerbeschreibung', 'Problembeschreibung'],
  ticket_number: ['Ticketnummer', 'Ticket-Nr.', 'Vorgangsnummer'],
  priority: ['Priorität', 'Dringlichkeit'],
  category: ['Kategorie', 'Warengruppe', 'Artikelgruppe', 'Produktgruppe'],
  assigned_to: ['Zugewiesen an', 'Zuständig', 'Zuständiger', 'Bearbeiter', 'Verantwortlich', 'Verantwortlicher'],
  assigned_team: ['Zugewiesenes Team', 'Zuständiges Team'],
  created_at: ['Erstellt am', 'Erstellungsdatum', 'Angelegt am', 'Erfasst am', 'Eröffnet am'],
  updated_at: ['Geändert am', 'Zuletzt geändert', 'Aktualisiert am'],
  closed_at: ['Geschlossen am', 'Abgeschlossen am', 'Erledigt am'],
  due_at: ['Fällig am', 'Fälligkeit', 'Fälligkeitsdatum', 'Fällig bis'],
  start_at: ['Startdatum', 'Beginn', 'Anfangsdatum'],
  phase: ['Phasenname', 'Projektphase'],
  task: ['Aufgabe', 'Aufgabenname', 'Aufgabentitel'],
  task_kind: ['Aufgabentyp', 'Aufgabenart'],
  service: ['Leistung', 'Dienstleistung'],
  estimated_hours: ['Geschätzte Stunden', 'Geplante Stunden', 'Sollstunden', 'Soll-Stunden'],
  actual_hours: ['Tatsächliche Stunden', 'Geleistete Stunden', 'Iststunden', 'Ist-Stunden'],
  device: ['Gerätename', 'Gerät', 'Gerätebezeichnung', 'Bezeichnung', 'Rechnername', 'Computername'],
  device_kind: ['Gerätetyp', 'Geräteart'],
  serial_number: ['Seriennummer', 'Serien-Nr.', 'Serien-Nummer'],
  manufacturer: ['Hersteller'],
  model: ['Modell', 'Modellbezeichnung'],
  inventory_number: ['Inventarnummer', 'Inventar-Nr.'],
  purchased_on: ['Kaufdatum', 'Anschaffungsdatum'],
  warranty_until: ['Garantie bis', 'Garantieende', 'Gewährleistung bis'],
  item: ['Artikelname', 'Artikelbezeichnung', 'Produktname', 'Produktbezeichnung', 'Bezeichnung', 'Artikel', 'Produkt'],
  item_number: ['Artikelnummer', 'Artikel-Nr.', 'Art.-Nr.', 'Produktnummer', 'Materialnummer'],
  unit: ['Einheit', 'Mengeneinheit', 'Maßeinheit'],
  sales_price: ['Verkaufspreis', 'VK-Preis', 'VK', 'Listenpreis'],
  cost: ['Einkaufspreis', 'EK-Preis', 'EK', 'Kosten'],
  // After the two above: which of them it is depends on the list.
  price: ['Preis', 'Einzelpreis', 'Stückpreis'],
  currency: ['Währung', 'Währungscode'],
  supplier: ['Lieferant', 'Lieferantenname', 'Händler'],
  supplier_item_number: ['Lieferanten-Artikelnummer', 'Lieferanten-Art.-Nr.'],
  lead_time_days: ['Lieferzeit (Tage)', 'Lieferzeit in Tagen'],
} as const satisfies Record<string, readonly string[]>;

export type GermanColumnMeaning = keyof typeof NAMES;

const MEANINGS = Object.keys(NAMES) as GermanColumnMeaning[];

/** Ignores case, spaces and signs, and reads `ß` and umlauts like their spelling in ASCII. */
export function normalizeGermanName(name: string): string {
  return name.normalize('NFC').toLowerCase()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .replace(/[^\p{L}\p{N}]/gu, '');
}

const RANKS: ReadonlyMap<GermanColumnMeaning, ReadonlyMap<string, number>> = new Map(MEANINGS.map((meaning) => {
  const names: readonly string[] = NAMES[meaning];
  return [meaning, new Map(names.map((name, rank) => [normalizeGermanName(name), rank]))];
}));

const PERSON_NAME = normalizeGermanName('Name');

/**
 * Says for every column which field it holds: `known` first, then its German name. `null` when neither says so.
 *
 * `fields` gives the meanings this import has a place for. A German name never takes a field that a column already has,
 * and gives a field to one column only. When several meanings share a field, the earlier one in the list above gets it.
 *
 * Next to "Vorname", a column "Name" holds the last name. That needs a `last_name` in `fields`; `null` there says that
 * the import has no such field, and the column stays without one instead of being taken for the full name.
 */
export function mapGermanColumns<Field extends string>(
  headers: readonly string[],
  fields: Partial<Record<GermanColumnMeaning, Field | null>>,
  known: (header: string) => Field | null | undefined,
): Array<Field | null> {
  const names = headers.map(normalizeGermanName);
  const has = (meaning: GermanColumnMeaning) => names.some((name) => RANKS.get(meaning)!.has(name));
  const nameIsLastName = 'last_name' in fields && has('first_name') && !has('last_name');

  const mapped = headers.map((header, index) => (
    nameIsLastName && names[index] === PERSON_NAME ? fields.last_name ?? null : known(header) ?? null));
  const taken = new Set(mapped);
  for (const meaning of MEANINGS) {
    const field = fields[meaning];
    if (!field || taken.has(field)) continue;
    const ranks = RANKS.get(meaning)!;
    let best = -1;
    names.forEach((name, index) => {
      if (mapped[index] !== null || !ranks.has(name)) return;
      if (best < 0 || ranks.get(name)! < ranks.get(names[best])!) best = index;
    });
    if (best < 0) continue;
    mapped[best] = field;
    taken.add(field);
  }
  return mapped;
}

/** True for a listed German name, so that a loose English rule does not see "name" in "Firmenname". */
export function isGermanColumnName(header: string): boolean {
  const name = normalizeGermanName(header);
  return MEANINGS.some((meaning) => RANKS.get(meaning)!.has(name));
}
