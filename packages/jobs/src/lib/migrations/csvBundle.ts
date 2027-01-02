import { createWriteStream } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { once } from 'node:events';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import {
  AMP_AUXILIARY_TABLES,
  AMP_ENTITY_REFERENCES,
  AMP_ENTITY_TABLES,
  AMP_LIMITS,
  AMP_MONEY_CURRENCY_SOURCES,
  AMP_TABLE_COLUMNS,
  columnsRequiringAmp216,
  columnsRequiringAmp217,
  columnsRequiringAmp218,
  columnsRequiringAmp219,
  columnsRequiringAmp220,
  moneyFields,
  type AmpEntityType,
  type AmpPackageRows,
} from '@alga-psa/migration-spec';
import { minorUnitsToPlainDecimalText } from '@alga-psa/core/formatters';
import { streamedBatches, type AmpStreamedEntity } from './auditEntries';
import type { InvoicePdf } from './invoicePdfs';
import { createAmpTemporaryDirectory, ZipFileWriter, type AmpAttachmentInput } from '@alga-psa/migration-sdk';

/** Above this, an entry is stored rather than deflated: deflate needs the whole entry in memory. */
const DEFLATE_MAX_BYTES = 8 * 1024 * 1024;

/** A sealed CSV bundle on private temporary disk. The caller streams it and disposes it. */
export interface CsvBundleResult {
  path: string;
  size: number;
  entryCount: number;
  /** Data rows written per entity; identical to the AMP package's counts by construction. */
  rowCounts: Record<string, number>;
  dispose: () => Promise<void>;
}

export interface CsvBundleInput {
  rows: AmpPackageRows;
  /** Staged attachment bytes from the same snapshot, keyed by digest. */
  attachments: readonly AmpAttachmentInput[];
  /** Record types on disk rather than in `rows`. */
  streamed?: readonly AmpStreamedEntity[];
  includeFiles: boolean;
  /** Where the PDF of each finalized invoice is; with it, `invoices.csv` names the file. */
  invoicePdfs?: ReadonlyMap<string, InvoicePdf>;
  signal?: AbortSignal;
  manifest: {
    packageId: string;
    formatVersion: string;
    producerName: string;
    producerVersion: string;
    exportStartedAt: string;
    exportCompletedAt: string;
  };
}

/** A cell the caller gave us as a value, not yet a CSV field. */
type CellValue = unknown;

/**
 * A number this writer formatted itself (a money decimal). It is never user
 * text, so it is written as the number it is: a negative amount must stay
 * `-5.00`, not become the literal text `'-5.00` a spreadsheet will not add up.
 */
class CsvNumber {
  constructor(readonly text: string) {}
}

export function csvNumber(text: string): CsvNumber {
  return new CsvNumber(text);
}

/**
 * RFC 4180 field. A value is quoted when it carries a delimiter, a quote, a
 * newline or edge whitespace a spreadsheet would eat; embedded quotes double.
 */
function csvField(value: string): string {
  return /[",\r\n]|^\s|\s$/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

/**
 * Spreadsheets execute a cell that starts with one of these, so a hostile
 * ticket title cannot be allowed to become a formula. Numbers are written by
 * the serializer, never by a user, so a negative number is left alone and only
 * string cells are prefixed.
 */
export function neutralizeCsvInjection(value: string): string {
  return /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
}

export function csvCell(value: CellValue): string {
  if (value == null) return '';
  if (value instanceof CsvNumber) return csvField(value.text);
  if (typeof value === 'number' || typeof value === 'boolean') return csvField(String(value));
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return csvField(neutralizeCsvInjection(text));
}

/** A reader opening `contacts.csv` needs the organization's name, not only its id. */
function displayName(row: Record<string, unknown>): string | null {
  const text = (key: string) => (typeof row[key] === 'string' && row[key] ? String(row[key]) : null);
  const names = [text('first_name'), text('last_name')].filter(Boolean);
  return (
    text('name') ??
    text('title') ??
    (names.length ? names.join(' ') : null) ??
    text('username') ??
    text('label') ??
    text('slug') ??
    text('email') ??
    null
  );
}

/** `total_minor` → `total`, the decimal column written beside it. */
function decimalColumnFor(column: string): string {
  return column.endsWith('_minor') ? column.slice(0, -'_minor'.length) : `${column}_decimal`;
}

/**
 * The currency a money column is denominated in: the row's own currency, or the
 * one it inherits through its required parent (an invoice charge is in its
 * invoice's currency).
 */
function currencyResolver(
  entity: AmpEntityType,
  rows: Record<string, ReadonlyArray<Record<string, unknown>>>
): ((row: Record<string, unknown>) => string | null) | null {
  const source = AMP_MONEY_CURRENCY_SOURCES[entity];
  if (!source) return null;
  if (source.own) return row => (typeof row[source.own!] === 'string' ? String(row[source.own!]) : null);
  const edge = AMP_ENTITY_REFERENCES[entity].find(candidate => candidate.column === source.through);
  const parentCurrency = edge ? currencyResolver(edge.targetTable, rows) : null;
  if (!edge || !parentCurrency) return null;
  const byParent = new Map(
    (rows[edge.targetTable] ?? []).map(parent => [String(parent.package_record_id), parentCurrency(parent)])
  );
  return row => {
    const currency = byParent.get(String(row[source.through!]));
    return typeof currency === 'string' ? currency : null;
  };
}

/** `organization_package_record_id` → `organization_name`, the column written beside it. */
function referenceNameColumn(column: string): string | null {
  return column.endsWith('_package_record_id') ? `${column.slice(0, -'_package_record_id'.length)}_name` : null;
}

function referenceTargets(entity: AmpEntityType): Record<string, AmpEntityType> {
  return Object.fromEntries(AMP_ENTITY_REFERENCES[entity].map(edge => [edge.column, edge.targetTable]));
}

async function* spooledRows(entity: AmpStreamedEntity): AsyncGenerator<Record<string, unknown>> {
  for await (const batch of streamedBatches(entity)) yield* batch;
}

/** Streams one CSV to disk; a row is handed to the OS as soon as it is formatted. */
class CsvWriter {
  private readonly stream;
  rowsWritten = 0;

  constructor(path: string, private readonly columns: readonly string[]) {
    this.stream = createWriteStream(path, { flags: 'wx', mode: 0o600 });
  }

  /** UTF-8 BOM first: Excel reads a BOM-less file as the local code page. */
  async begin(): Promise<void> {
    await this.put(`﻿${this.columns.map(column => csvField(column)).join(',')}\r\n`);
  }

  async writeRow(values: readonly CellValue[]): Promise<void> {
    await this.put(`${values.map(csvCell).join(',')}\r\n`);
    this.rowsWritten += 1;
  }

  private async put(text: string): Promise<void> {
    if (!this.stream.write(text)) await once(this.stream, 'drain');
  }

  async close(): Promise<void> {
    this.stream.end();
    await once(this.stream, 'finish');
  }
}

/** A ZIP entry name that cannot leave `files/`, with duplicates made distinct. */
export function sanitizedFileEntryName(fileName: string | null | undefined, fallback: string, taken: Set<string>): string {
  const base = String(fileName ?? '')
    .split(/[\\/]/)
    .pop()!
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/^\.+/, '')
    .trim();
  const safe = base.length > 0 && base !== '.' && base !== '..' ? base.slice(0, 180) : fallback;
  const dot = safe.lastIndexOf('.');
  const stem = dot > 0 ? safe.slice(0, dot) : safe;
  const extension = dot > 0 ? safe.slice(dot) : '';
  let candidate = `files/${safe}`;
  for (let sequence = 2; taken.has(candidate); sequence += 1) candidate = `files/${stem}-${sequence}${extension}`;
  taken.add(candidate);
  return candidate;
}

const README = `This ZIP is a CSV rendering of one Alga export snapshot.

<entity>.csv    One file per exported record type, with a header row. Values are
                UTF-8 (with a byte-order mark so a spreadsheet reads them
                correctly), quoted per RFC 4180, and timestamps are ISO-8601 in
                UTC. An empty cell is a null. A reference column holds the
                exported id of the referenced record; the <reference>_name
                column beside it holds that record's display name where the
                snapshot has one. A money column holds integer minor units (US
                cents, for example) and the column beside it, without the
                _minor suffix, holds the same amount as a decimal in that
                record's currency; both stay numbers, negative ones included.
                A text cell that begins with =, +, -, @, a tab or a carriage
                return is prefixed with an apostrophe so no spreadsheet treats
                exported text as a formula.
manifest.json   The package id this bundle shares with its .amp sibling, the
                snapshot window, the producer, and the record count per entity.
audit_entries.csv
                The log of recorded changes: when, who, what was done and to
                which record. An entry stays when its record or its author is
                gone; actor_source_id and record_source_id then hold their
                original ids and the exported ids beside them are empty. The
                entries are not in order of time: sort them by occurred_at.
                Entries about credentials, passwords and sign-in are never
                here; exclusions.csv says how many were left out, and of what.
exclusions.csv  Everything the export deliberately left out, with the reason.
custom_field_values.csv
                Present when the export carries user-defined field values (an
                inventory attribute declared by an asset type, for example),
                each one naming the record it belongs to.
package_diagnostics.csv
                Present when the producer had something to report about the
                package itself, such as a value truncated to an AMP limit.
files.csv       The exported file records. When files were included, each row
                also carries the path of its bytes under files/, their SHA-256
                and their byte size.
invoices.csv    When files were included, pdf_path names the PDF of each finalized
                invoice and credit note under files/. pdf_origin is "stored"
                for the PDF that was emailed, shown to the client or made
                after the invoice was finalized, "rendered_for_export" for one
                made for this export because no stored PDF could be confirmed
                as the issued one (pdf_rendered_at says when; it may differ
                from what the client received, and its file name says that it
                is not the original), and "none" when there is no PDF. A copy
                that could not be confirmed is among the other files. A draft
                has none of the three.
attachments.csv Present when files were included: every exported byte stream,
                including conversation attachments that belong to a comment
                rather than to a file record, mapped to its path under files/.
files/          The file bytes themselves.
protected_files.csv
                Files posted in named ticket conversations, with the conversation
                and audience each came from. They were readable only by that
                conversation's audience, so treat them accordingly. An import of
                the .amp package holds them back. With files included, their
                bytes are under protected-files/.
protected-files/
                The bytes of those files, kept apart from files/.

The .amp package of the same export is the re-importable form; this bundle is
for reading. Both are generated from the same database snapshot, so their
record counts match.
`;

/**
 * Write an AMP snapshot as a ZIP of per-entity CSV files. Rows are streamed to
 * disk one at a time and file bytes are copied entry by entry, so neither the
 * records nor the attachments are ever held whole in memory.
 */
export async function writeCsvBundle(input: CsvBundleInput): Promise<CsvBundleResult> {
  const directory = createAmpTemporaryDirectory('package');
  const dispose = () => rm(directory, { recursive: true, force: true });
  try {
    const rows = input.rows as unknown as Record<string, ReadonlyArray<Record<string, unknown>>>;
    const rowCounts: Record<string, number> = {};
    const entries: Array<{ name: string; path: string }> = [];

    // Every staged byte, named once, so the files entity and the byte index agree.
    const stagedByDigest = new Map(input.attachments.map(attachment => [attachment.sha256, attachment]));
    const files: Array<{ name: string; staged: AmpAttachmentInput; record: Record<string, unknown> }> = [];
    /** What the ZIP holds under `files/`. */
    const packed: Array<{ name: string; staged: AmpAttachmentInput }> = [];
    const nameByAttachment = new Map<string, string>();
    if (input.includeFiles) {
      const taken = new Set<string>();
      for (const attachment of input.rows.attachments ?? []) {
        const staged = stagedByDigest.get(attachment.sha256);
        if (!staged) continue;
        // A stored PDF that is attached to its invoice as well is one file with two owners.
        const pdf = attachment.entity_type === 'invoices' ? input.invoicePdfs?.get(attachment.entity_package_record_id) : undefined;
        const shared = pdf?.attachmentId === attachment.package_record_id ? undefined : nameByAttachment.get(pdf?.attachmentId ?? '');
        const name = shared ?? sanitizedFileEntryName(attachment.file_name, attachment.sha256, taken);
        nameByAttachment.set(attachment.package_record_id, name);
        if (!shared) packed.push({ name, staged });
        files.push({ name, staged, record: attachment as unknown as Record<string, unknown> });
      }
    }
    const bytesByOwner = new Map(files.map(file => [String(file.record.entity_package_record_id), file]));
    // Named-conversation files have no owner and sit in a folder of their own.
    const protectedNames = new Set<string>();
    const protectedFiles = (input.rows.protected_files ?? []).map(record => {
      const staged = input.includeFiles ? stagedByDigest.get(record.sha256) : undefined;
      const name = staged ? sanitizedFileEntryName(record.file_name, record.sha256, protectedNames).replace(/^files\//, 'protected-files/') : null;
      return { record, staged, name };
    });

    // Display names are resolved from the snapshot itself, so a reference never
    // needs a second database read.
    const namesByEntity = new Map<string, Map<string, string>>();
    for (const entity of AMP_ENTITY_TABLES) {
      const records = rows[entity] ?? [];
      if (records.length === 0) continue;
      const index = new Map<string, string>();
      for (const record of records) {
        const name = displayName(record);
        if (name) index.set(String(record.package_record_id), name);
      }
      namesByEntity.set(entity, index);
    }

    for (const entity of AMP_ENTITY_TABLES) {
      const spooled = input.streamed?.find(candidate => candidate.table === entity);
      const records = spooled?.count ? spooledRows(spooled) : rows[entity] ?? [];
      if (Array.isArray(records) && records.length === 0) continue;
      const targets = referenceTargets(entity);
      const columns: string[] = [];
      /** Only the columns this writer adds; a native `status_name` stays the record's own value. */
      const resolvedNames = new Map<string, { column: string; target: AmpEntityType }>();
      // A workspace without a tax provider gets the headers it always got.
      const absent = [...columnsRequiringAmp216(input.manifest.formatVersion, entity), ...columnsRequiringAmp217(input.manifest.formatVersion, entity), ...columnsRequiringAmp218(input.manifest.formatVersion, entity), ...columnsRequiringAmp219(input.manifest.formatVersion, entity), ...columnsRequiringAmp220(input.manifest.formatVersion, entity)];
      for (const column of AMP_TABLE_COLUMNS[entity]) {
        if (absent.includes(column)) continue;
        columns.push(column);
        const nameColumn = referenceNameColumn(column);
        const target = targets[column];
        // Several entities already carry the name themselves (tickets.status_name);
        // a second column of the same name would make the header ambiguous.
        if (!nameColumn || !target || AMP_TABLE_COLUMNS[entity].includes(nameColumn) || resolvedNames.has(nameColumn)) continue;
        columns.push(nameColumn);
        resolvedNames.set(nameColumn, { column, target });
      }
      // A spreadsheet reader wants 10.50, not 1050, so each minor-unit column
      // gets a decimal column beside it in the row's own currency.
      const money = moneyFields(entity);
      const currencyOf = money.length > 0 ? currencyResolver(entity, rows) : null;
      const decimals = new Map<string, string>();
      if (currencyOf) {
        for (const column of money) {
          const decimal = decimalColumnFor(column);
          if (columns.includes(decimal)) continue;
          columns.splice(columns.indexOf(column) + 1, 0, decimal);
          decimals.set(decimal, column);
        }
      }
      // files.csv is where a reader looks for "which record is which file", so the
      // file records carry their path and digest beside their metadata.
      const byteColumns = entity === 'files' && input.includeFiles ? ['path', 'sha256', 'byte_size'] : [];
      columns.push(...byteColumns);
      const pdfColumns = entity === 'invoices' && input.includeFiles && input.invoicePdfs ? ['pdf_path', 'pdf_origin', 'pdf_rendered_at'] : [];
      columns.push(...pdfColumns);
      const path = join(directory, `${entity}.csv`);
      const writer = new CsvWriter(path, columns);
      await writer.begin();
      for await (const record of records) {
        const bytes = byteColumns.length ? bytesByOwner.get(String(record.package_record_id)) : undefined;
        const pdf = pdfColumns.length ? input.invoicePdfs?.get(String(record.package_record_id)) : undefined;
        await writer.writeRow(
          columns.map(column => {
            if (byteColumns.includes(column)) {
              if (column === 'path') return bytes?.name ?? null;
              if (column === 'sha256') return bytes?.staged.sha256 ?? null;
              if (column === 'byte_size') return bytes?.staged.size ?? null;
            }
            if (pdfColumns.includes(column)) {
              if (column === 'pdf_path') return pdf?.attachmentId ? nameByAttachment.get(pdf.attachmentId) ?? null : null;
              return (column === 'pdf_origin' ? pdf?.origin : pdf?.renderedAt) ?? null;
            }
            const minorColumn = decimals.get(column);
            if (minorColumn) {
              const amount = record[minorColumn];
              const currency = currencyOf?.(record);
              return amount == null || !currency
                ? null
                : csvNumber(minorUnitsToPlainDecimalText(Number(amount), 'en-US', currency));
            }
            const resolved = resolvedNames.get(column);
            if (resolved) {
              const value = record[resolved.column];
              return value == null ? null : namesByEntity.get(resolved.target)?.get(String(value)) ?? null;
            }
            return record[column];
          })
        );
      }
      await writer.close();
      rowCounts[entity] = writer.rowsWritten;
      entries.push({ name: `${entity}.csv`, path });
    }

    // Auxiliary tables are rows of the same snapshot: a declared asset
    // attribute is the tenant's own data and has to be in the bundle too, or the
    // counts the screen shows would name rows no file in it contains. Driven by
    // the catalog, so a new auxiliary table needs no code here; the two with a
    // shape of their own are written below.
    for (const table of AMP_AUXILIARY_TABLES) {
      if (table === 'exclusions' || table === 'attachments' || table === 'protected_files') continue;
      const records = rows[table] ?? [];
      if (records.length === 0) continue;
      const columns = AMP_TABLE_COLUMNS[table];
      const path = join(directory, `${table}.csv`);
      const writer = new CsvWriter(path, columns);
      await writer.begin();
      for (const record of records) await writer.writeRow(columns.map(column => record[column]));
      await writer.close();
      rowCounts[table] = writer.rowsWritten;
      entries.push({ name: `${table}.csv`, path });
    }

    if (protectedFiles.length) {
      const columns = AMP_TABLE_COLUMNS.protected_files;
      const protectedPath = join(directory, 'protected_files.csv');
      const writer = new CsvWriter(protectedPath, ['path', ...columns]);
      await writer.begin();
      for (const file of protectedFiles) {
        await writer.writeRow([file.name, ...columns.map(column => (file.record as unknown as Record<string, unknown>)[column])]);
      }
      await writer.close();
      rowCounts.protected_files = writer.rowsWritten;
      entries.push({ name: 'protected_files.csv', path: protectedPath });
    }

    const exclusionsPath = join(directory, 'exclusions.csv');
    const exclusions = new CsvWriter(exclusionsPath, ['reason', 'detail', 'entity_type', 'entity_package_record_id']);
    await exclusions.begin();
    for (const exclusion of input.rows.exclusions ?? []) {
      await exclusions.writeRow([exclusion.reason, exclusion.detail, exclusion.entity_type ?? null, exclusion.entity_package_record_id ?? null]);
    }
    await exclusions.close();
    entries.push({ name: 'exclusions.csv', path: exclusionsPath });

    if (input.includeFiles) {
      const attachmentsPath = join(directory, 'attachments.csv');
      const attachmentsCsv = new CsvWriter(attachmentsPath, [
        'path', 'file_name', 'media_type', 'byte_size', 'sha256', 'entity_type', 'entity_package_record_id',
      ]);
      await attachmentsCsv.begin();
      for (const file of files) {
        await attachmentsCsv.writeRow([
          file.name,
          file.record.file_name ?? null,
          file.record.media_type ?? null,
          file.staged.size,
          file.staged.sha256,
          file.record.entity_type ?? null,
          file.record.entity_package_record_id ?? null,
        ]);
      }
      await attachmentsCsv.close();
      rowCounts.attachments = attachmentsCsv.rowsWritten;
      entries.push({ name: 'attachments.csv', path: attachmentsPath });
    }

    const byteEntries = [...packed, ...protectedFiles.flatMap(({ name, staged }) => name && staged ? [{ name, staged }] : [])];
    const manifestPath = join(directory, 'manifest.json');
    await writeTextFile(manifestPath, `${JSON.stringify({
      package_id: input.manifest.packageId,
      format_version: input.manifest.formatVersion,
      producer_name: input.manifest.producerName,
      producer_version: input.manifest.producerVersion,
      export_started_at: input.manifest.exportStartedAt,
      export_completed_at: input.manifest.exportCompletedAt,
      include_files: input.includeFiles,
      row_counts: Object.fromEntries(Object.entries(rowCounts).filter(([entity]) => !entity.endsWith('.csv'))),
      file_count: byteEntries.length,
      exclusion_count: (input.rows.exclusions ?? []).length,
    }, null, 2)}\n`);
    entries.push({ name: 'manifest.json', path: manifestPath });

    const readmePath = join(directory, 'README.txt');
    await writeTextFile(readmePath, README);
    entries.push({ name: 'README.txt', path: readmePath });

    if (entries.length + byteEntries.length > AMP_LIMITS.zipEntries) {
      throw new Error(`The CSV bundle would need ${entries.length + byteEntries.length} ZIP entries, more than the ${AMP_LIMITS.zipEntries} allowed.`);
    }

    const bundlePath = join(directory, 'export-csv.zip');
    const writer = new ZipFileWriter(bundlePath);
    try {
      for (const entry of entries) {
        const { size } = await stat(entry.path);
        writer.addFile(entry.name, entry.path, size > DEFLATE_MAX_BYTES ? 'store' : 'deflate');
        await setImmediate();
      }
      for (const file of byteEntries) {
        writer.addFile(file.name, file.staged.filePath, file.staged.size > DEFLATE_MAX_BYTES ? 'store' : 'deflate');
        input.signal?.throwIfAborted();
        await setImmediate();
      }
      writer.finish();
    } catch (error) {
      writer.finish();
      throw error;
    }
    // The CSV sources are only inputs to the archive; the ZIP is the artifact.
    for (const entry of entries) await rm(entry.path, { force: true });

    return {
      path: bundlePath,
      size: (await stat(bundlePath)).size,
      entryCount: entries.length + byteEntries.length,
      rowCounts,
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

async function writeTextFile(path: string, content: string): Promise<void> {
  const stream = createWriteStream(path, { flags: 'wx', mode: 0o600 });
  stream.end(content);
  await once(stream, 'finish');
}
