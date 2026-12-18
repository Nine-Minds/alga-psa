/** Data only. Shared by the connector, puller, upload validator and browser. */
export interface MigrationRecordType {
  type: string;
  requires: readonly string[];
  always?: boolean;
}

// Only external PSA entities are selectable. Boards, statuses and technicians
// are tenant mappings. Contract drafts have no lines and time has no service.
const common: MigrationRecordType[] = [
  { type: 'organizations', requires: [], always: true },
  { type: 'locations', requires: ['organizations'], always: true },
  { type: 'contacts', requires: ['organizations', 'locations'], always: true },
  { type: 'tickets', requires: ['organizations', 'locations', 'contacts'] },
  { type: 'ticket_comments', requires: ['tickets', 'contacts'] },
  { type: 'time_entries', requires: ['tickets'] },
  { type: 'attachments', requires: ['tickets'] },
  { type: 'assets', requires: ['organizations', 'locations', 'contacts'] },
  { type: 'contracts', requires: ['organizations'] },
];

export const connectWiseRecordTypes: readonly MigrationRecordType[] = [...common, { type: 'products', requires: [] }];
export const mspManagerRecordTypes: readonly MigrationRecordType[] = common;

export const connectWiseFiles: Record<string, string> = {
  'companies.csv': 'organizations', 'sites.csv': 'locations', 'contacts.csv': 'contacts',
  'service_tickets.csv': 'tickets', 'ticket_notes.csv': 'ticket_comments', 'configurations.csv': 'assets',
  'products.csv': 'products', 'agreements.csv': 'contracts', 'time_entries.csv': 'time_entries',
  'attachments.csv': 'attachments',
};

export const mspManagerFeeds: Record<string, string> = {
  Customers: 'organizations', Locations: 'locations', Contacts: 'contacts', AssetsView: 'assets',
  TicketsView: 'tickets', TicketsNotes: 'ticket_comments', TicketsResponses: 'ticket_comments',
  ServiceItems: 'contracts', ServiceItemRates: 'contracts', TicketTimeEntriesView: 'time_entries',
  TicketsAttachments: 'attachments',
};

export function requiredBy(roster: readonly MigrationRecordType[], excluded: readonly string[], type: string) {
  return roster.find(item => !excluded.includes(item.type) && item.requires.includes(type))?.type;
}

export function selectionError(roster: readonly MigrationRecordType[], excluded: readonly string[]) {
  if (!Array.isArray(excluded)) return { required: false, message: 'Expected a list of record types' };
  for (const type of excluded) {
    const item = roster.find(candidate => candidate.type === type);
    if (!item) return { required: false, message: `Unknown record type "${type}"` };
    const dependent = requiredBy(roster, excluded, type);
    if (dependent || item.always) return {
      required: true,
      message: dependent ? `Cannot exclude ${type} while ${dependent} requires it` : `${type} is always required`,
    };
  }
}

export function selectedExclusions(roster: readonly MigrationRecordType[], excluded: readonly string[] = []) {
  const error = selectionError(roster, excluded);
  if (error) throw new Error(error.message);
  return [...new Set(excluded)].sort();
}
