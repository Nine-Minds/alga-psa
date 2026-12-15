/**
 * The six statements a ConnectWise PSA pull runs, and nothing else.
 *
 * They are constants. The only parts that vary are bound parameters: the
 * keyset position, the since date and the excluded board ids (FR44). No
 * operator input is ever concatenated into SQL — the database name is a
 * connection property, and a board id is an `int` parameter.
 *
 * Each statement produces exactly the columns the `connectwise-psa-csv`
 * connector reads from an uploaded export, so a pulled set and a hand-made one
 * convert through the same unmodified connector (FR5). The connector's
 * expectations are in `packages/migration-connectors/src/connectwise/README.md`.
 *
 * What the proven manual export taught, carried here so nobody has to learn it
 * twice (FR43):
 *
 *  - **Base tables, not the reporting views.** `v_rpt_Service` was too slow to
 *    export and one export from it truncated mid-row.
 *  - **`Contact_RecID = 0` means "none".** `NULLIF` turns it into an empty
 *    cell, which the connector reads as no requester, rather than a reference
 *    to a contact that does not exist.
 *  - **The ticket description is the first problem note**, not the view's
 *    description column, which concatenates every discussion note in the
 *    ticket. `OUTER APPLY` takes the earliest note flagged as the problem.
 *  - **Timestamps are emitted as UTC ISO-8601** (`CONVERT(varchar(19), …, 126)
 *    + 'Z'`), because the connector parses a timestamp, not a locale.
 *  - **A date is emitted as a date** (`CONVERT(varchar(10), …, 23)`). A
 *    configuration's purchase date is the one date-only column, and the
 *    connector's `purchase_date` takes `YYYY-MM-DD` or `M/D/YYYY` and nothing
 *    else: give it a timestamp and every asset loses its purchase date with a
 *    `CW_INVALID_DATE` warning per row.
 *  - **A note is internal when the internal-analysis flag is set.**
 *
 * The physical column names below come from that export. `check` runs every
 * statement once before the review step, so a name this schema spells
 * differently is reported as an unreadable table while the operator is still
 * choosing options — not half way through a copy.
 */
import type { PullSqlParameter, PullSqlStatement } from '../sql';

/** Rows per keyset batch. Short queries, bounded memory (FR45/NFR1). */
export const CONNECTWISE_BATCH_SIZE = 5_000;

/** The six files the connector reads, and the table each one comes from. */
export const CONNECTWISE_FEEDS = [
  { feed: 'Company', fileName: 'companies.csv', table: 'Company', key: 'Company_RecID' },
  { feed: 'Company_Address', fileName: 'sites.csv', table: 'Company_Address', key: 'Site_RecID' },
  { feed: 'Contact', fileName: 'contacts.csv', table: 'Contact', key: 'Contact_RecID' },
  { feed: 'SR_Service', fileName: 'service_tickets.csv', table: 'SR_Service', key: 'SR_Service_RecID' },
  { feed: 'SR_Detail', fileName: 'ticket_notes.csv', table: 'SR_Detail', key: 'SR_Detail_RecID' },
  { feed: 'Config', fileName: 'configurations.csv', table: 'Config', key: 'Config_RecID' },
] as const;

export type ConnectWiseFeedName = (typeof CONNECTWISE_FEEDS)[number]['feed'];

/** The CSV columns of each file, in the order the header declares them. */
export const CONNECTWISE_COLUMNS: Record<ConnectWiseFeedName, readonly string[]> = {
  Company: ['Company_RecID', 'Company_Name', 'Website_URL', 'PhoneNbr'],
  Company_Address: [
    'Site_RecID', 'Company_RecID', 'Site_Name', 'Address_Line1', 'Address_Line2',
    'City', 'State_ID', 'Zip', 'Country',
  ],
  Contact: ['Contact_RecID', 'Company_RecID', 'First_Name', 'Last_Name', 'Email', 'Phone', 'Title'],
  SR_Service: [
    'SR_Service_RecID', 'Company_RecID', 'Contact_RecID', 'Summary', 'Detail_Description',
    'Status_Description', 'Urgency', 'SR_Board_Name', 'Date_Entered_UTC', 'Last_Update_UTC', 'Date_Closed_UTC',
  ],
  SR_Detail: [
    'SR_Detail_RecID', 'SR_Service_RecID', 'Contact_RecID', 'Detail_Notes', 'Internal_Flag', 'Date_Created_UTC',
  ],
  Config: [
    'Config_RecID', 'Company_RecID', 'Config_Name', 'Config_Type', 'Serial_Nbr',
    'Manufacturer_Name', 'Model_Nbr', 'Purchase_Date',
  ],
};

/** `CONVERT(varchar(19), col, 126) + 'Z'` — ISO-8601, in UTC, as text. */
const utc = (column: string, alias: string): string =>
  `CASE WHEN ${column} IS NULL THEN NULL ELSE CONVERT(varchar(19), ${column}, 126) + 'Z' END AS ${alias}`;

/** `CONVERT(varchar(10), col, 23)` — `YYYY-MM-DD`, for a date-only column. */
const isoDate = (column: string, alias: string): string =>
  `CASE WHEN ${column} IS NULL THEN NULL ELSE CONVERT(varchar(10), ${column}, 23) END AS ${alias}`;

export interface ConnectWiseStatementOptions {
  lastKey: number;
  batchSize: number;
  /** ISO date; tickets created or updated on or after it. */
  since?: string | null;
  /** Board ids to leave out, as integers. */
  excludeBoards?: readonly number[];
}

/** `@board0, @board1, …` — one bound parameter per excluded board. */
function boardParameters(boards: readonly number[]): { list: string; parameters: PullSqlParameter[] } {
  const parameters = boards.map((board, index) => ({
    name: `board${index}`,
    type: 'int' as const,
    value: board,
  }));
  return { list: parameters.map((parameter) => `@${parameter.name}`).join(', '), parameters };
}

const position = (options: ConnectWiseStatementOptions): PullSqlParameter[] => [
  { name: 'lastKey', type: 'int', value: options.lastKey },
  { name: 'batchSize', type: 'int', value: options.batchSize },
];

export function companiesStatement(options: ConnectWiseStatementOptions): PullSqlStatement {
  return {
    sql: `
      SELECT TOP (@batchSize)
        c.Company_RecID AS Company_RecID,
        c.Company_Name AS Company_Name,
        c.Web_Site AS Website_URL,
        c.Phone_Number AS PhoneNbr
      FROM Company AS c
      WHERE c.Company_RecID > @lastKey
      ORDER BY c.Company_RecID
    `,
    parameters: position(options),
  };
}

export function sitesStatement(options: ConnectWiseStatementOptions): PullSqlStatement {
  return {
    sql: `
      SELECT TOP (@batchSize)
        a.Site_RecID AS Site_RecID,
        a.Company_RecID AS Company_RecID,
        a.Site_Description AS Site_Name,
        a.Address_Line1 AS Address_Line1,
        a.Address_Line2 AS Address_Line2,
        a.City AS City,
        a.State_Identifier AS State_ID,
        a.Zip AS Zip,
        a.Country_Description AS Country
      FROM Company_Address AS a
      WHERE a.Site_RecID > @lastKey
      ORDER BY a.Site_RecID
    `,
    parameters: position(options),
  };
}

export function contactsStatement(options: ConnectWiseStatementOptions): PullSqlStatement {
  return {
    sql: `
      SELECT TOP (@batchSize)
        ct.Contact_RecID AS Contact_RecID,
        ct.Company_RecID AS Company_RecID,
        ct.First_Name AS First_Name,
        ct.Last_Name AS Last_Name,
        ct.Email_Address AS Email,
        ct.Phone_Number AS Phone,
        ct.Title AS Title
      FROM Contact AS ct
      WHERE ct.Contact_RecID > @lastKey
      ORDER BY ct.Contact_RecID
    `,
    parameters: position(options),
  };
}

/**
 * Tickets, with the two corrections that cost the most to learn: the requester
 * is `NULLIF(Contact_RecID, 0)`, and the description is the first note flagged
 * as the problem rather than the view's concatenation of every note.
 *
 * `since` and `excludeBoards` are applied here, and the notes statement joins
 * back to this selection so a note never arrives without its ticket (FR11).
 */
export function serviceTicketsStatement(options: ConnectWiseStatementOptions): PullSqlStatement {
  const boards = boardParameters([...(options.excludeBoards ?? [])]);
  const parameters: PullSqlParameter[] = [...position(options), ...boards.parameters];
  if (options.since) parameters.push({ name: 'since', type: 'datetime2', value: options.since });
  return {
    sql: `
      SELECT TOP (@batchSize)
        s.SR_Service_RecID AS SR_Service_RecID,
        s.Company_RecID AS Company_RecID,
        NULLIF(s.Contact_RecID, 0) AS Contact_RecID,
        s.Summary AS Summary,
        problem.Detail_Notes AS Detail_Description,
        st.Description AS Status_Description,
        ur.Description AS Urgency,
        b.Board_Name AS SR_Board_Name,
        ${utc('s.Date_Entered_UTC', 'Date_Entered_UTC')},
        ${utc('s.Last_Update_UTC', 'Last_Update_UTC')},
        ${utc('s.Date_Closed_UTC', 'Date_Closed_UTC')}
      FROM SR_Service AS s
      LEFT JOIN SR_Status AS st ON st.SR_Status_RecID = s.Status_RecID
      LEFT JOIN SR_Urgency AS ur ON ur.SR_Urgency_RecID = s.Urgency_RecID
      LEFT JOIN SR_Board AS b ON b.SR_Board_RecID = s.Board_RecID
      OUTER APPLY (
        SELECT TOP (1) d.Detail_Notes
        FROM SR_Detail AS d
        WHERE d.SR_Service_RecID = s.SR_Service_RecID AND d.Problem_Flag = 1
        ORDER BY d.SR_Detail_RecID
      ) AS problem
      WHERE s.SR_Service_RecID > @lastKey
        ${options.since ? 'AND (s.Date_Entered_UTC >= @since OR s.Last_Update_UTC >= @since)' : ''}
        ${boards.parameters.length > 0 ? `AND (s.Board_RecID IS NULL OR s.Board_RecID NOT IN (${boards.list}))` : ''}
      ORDER BY s.SR_Service_RecID
    `,
    parameters,
  };
}

/**
 * Notes, selected by their *ticket's* membership rather than their own date, so
 * a filtered pull stays referentially closed (FR11/FR46): the same `since` and
 * board conditions are applied to the joined ticket, never to the note.
 */
export function ticketNotesStatement(options: ConnectWiseStatementOptions): PullSqlStatement {
  const boards = boardParameters([...(options.excludeBoards ?? [])]);
  const parameters: PullSqlParameter[] = [...position(options), ...boards.parameters];
  if (options.since) parameters.push({ name: 'since', type: 'datetime2', value: options.since });
  return {
    sql: `
      SELECT TOP (@batchSize)
        d.SR_Detail_RecID AS SR_Detail_RecID,
        d.SR_Service_RecID AS SR_Service_RecID,
        NULLIF(d.Contact_RecID, 0) AS Contact_RecID,
        d.Detail_Notes AS Detail_Notes,
        CASE WHEN d.Internal_Analysis_Flag = 1 THEN 'true' ELSE 'false' END AS Internal_Flag,
        ${utc('d.Date_Created_UTC', 'Date_Created_UTC')}
      FROM SR_Detail AS d
      INNER JOIN SR_Service AS s ON s.SR_Service_RecID = d.SR_Service_RecID
      WHERE d.SR_Detail_RecID > @lastKey
        ${options.since ? 'AND (s.Date_Entered_UTC >= @since OR s.Last_Update_UTC >= @since)' : ''}
        ${boards.parameters.length > 0 ? `AND (s.Board_RecID IS NULL OR s.Board_RecID NOT IN (${boards.list}))` : ''}
      ORDER BY d.SR_Detail_RecID
    `,
    parameters,
  };
}

export function configurationsStatement(options: ConnectWiseStatementOptions): PullSqlStatement {
  return {
    sql: `
      SELECT TOP (@batchSize)
        cf.Config_RecID AS Config_RecID,
        cf.Company_RecID AS Company_RecID,
        cf.Config_Name AS Config_Name,
        ct.Description AS Config_Type,
        cf.Serial_Number AS Serial_Nbr,
        m.Manufacturer_Name AS Manufacturer_Name,
        cf.Model_Number AS Model_Nbr,
        ${isoDate('cf.Purchase_Date', 'Purchase_Date')}
      FROM Config AS cf
      LEFT JOIN Config_Type AS ct ON ct.Config_Type_RecID = cf.Config_Type_RecID
      LEFT JOIN Manufacturer AS m ON m.Manufacturer_RecID = cf.Manufacturer_RecID
      WHERE cf.Config_RecID > @lastKey
      ORDER BY cf.Config_RecID
    `,
    parameters: position(options),
  };
}

/** The statement for one feed; the only map from a feed name to SQL. */
export const CONNECTWISE_STATEMENTS: Record<
  ConnectWiseFeedName,
  (options: ConnectWiseStatementOptions) => PullSqlStatement
> = {
  Company: companiesStatement,
  Company_Address: sitesStatement,
  Contact: contactsStatement,
  SR_Service: serviceTicketsStatement,
  SR_Detail: ticketNotesStatement,
  Config: configurationsStatement,
};

/** `COUNT(*)` for a feed's base table; what the review step shows (FR48). */
export function countStatement(table: string): PullSqlStatement {
  const feed = CONNECTWISE_FEEDS.find((candidate) => candidate.table === table);
  if (!feed) throw new Error(`No ConnectWise feed reads ${table}`);
  // A constant per feed, chosen from the closed list above: the table name is
  // never operator input.
  return { sql: `SELECT COUNT_BIG(*) AS total FROM ${feed.table}` };
}

/** Tickets per board, for the board checkboxes and their counts (FR46). */
export function boardsStatement(options: { since?: string | null } = {}): PullSqlStatement {
  return {
    sql: `
      SELECT b.SR_Board_RecID AS id, b.Board_Name AS name, COUNT_BIG(s.SR_Service_RecID) AS tickets
      FROM SR_Board AS b
      LEFT JOIN SR_Service AS s ON s.Board_RecID = b.SR_Board_RecID
        ${options.since ? 'AND (s.Date_Entered_UTC >= @since OR s.Last_Update_UTC >= @since)' : ''}
      GROUP BY b.SR_Board_RecID, b.Board_Name
      ORDER BY b.Board_Name
    `,
    parameters: options.since ? [{ name: 'since', type: 'datetime2', value: options.since }] : [],
  };
}

/** How many tickets the options select, before anything is copied (FR3). */
export function selectedTicketsStatement(options: {
  since?: string | null;
  excludeBoards?: readonly number[];
}): PullSqlStatement {
  const boards = boardParameters([...(options.excludeBoards ?? [])]);
  const parameters: PullSqlParameter[] = [...boards.parameters];
  if (options.since) parameters.push({ name: 'since', type: 'datetime2', value: options.since });
  return {
    sql: `
      SELECT COUNT_BIG(*) AS total
      FROM SR_Service AS s
      WHERE 1 = 1
        ${options.since ? 'AND (s.Date_Entered_UTC >= @since OR s.Last_Update_UTC >= @since)' : ''}
        ${boards.parameters.length > 0 ? `AND (s.Board_RecID IS NULL OR s.Board_RecID NOT IN (${boards.list}))` : ''}
    `,
    parameters,
  };
}

/** How many notes those tickets have; a note follows its ticket, never its date. */
export function selectedNotesStatement(options: {
  since?: string | null;
  excludeBoards?: readonly number[];
}): PullSqlStatement {
  const boards = boardParameters([...(options.excludeBoards ?? [])]);
  const parameters: PullSqlParameter[] = [...boards.parameters];
  if (options.since) parameters.push({ name: 'since', type: 'datetime2', value: options.since });
  return {
    sql: `
      SELECT COUNT_BIG(*) AS total
      FROM SR_Detail AS d
      INNER JOIN SR_Service AS s ON s.SR_Service_RecID = d.SR_Service_RecID
      WHERE 1 = 1
        ${options.since ? 'AND (s.Date_Entered_UTC >= @since OR s.Last_Update_UTC >= @since)' : ''}
        ${boards.parameters.length > 0 ? `AND (s.Board_RecID IS NULL OR s.Board_RecID NOT IN (${boards.list}))` : ''}
    `,
    parameters,
  };
}
