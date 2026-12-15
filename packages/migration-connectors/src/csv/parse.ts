import { createReadStream } from 'node:fs';
import Papa from 'papaparse';
import ExcelJS from 'exceljs';

/**
 * A parsed spreadsheet: the header row plus one string record per data row.
 * Data rows are 1-based for diagnostics — row 1 is the first row after the
 * header. Values are raw strings; normalization happens in the engine.
 */
export interface ParsedSheet {
  headers: string[];
  rows: Array<Record<string, string>>;
}

/**
 * Parse a CSV or XLSX file into headers + string records. XLSX is selected
 * by the `.xlsx` extension; everything else is parsed as CSV.
 */
export async function parseSpreadsheet(path: string): Promise<ParsedSheet> {
  if (path.toLowerCase().endsWith('.xlsx')) {
    return parseXlsx(path);
  }
  return parseCsv(path);
}

export interface StreamingSheet {
  headers: string[];
  /** Replayable: lookup feeds may need a second pass without retaining rows. */
  rows: AsyncIterable<Record<string, string>>;
}

/** CSV stays on disk; XLSX keeps its existing workbook parsing behaviour. */
export async function streamSpreadsheet(path: string): Promise<StreamingSheet> {
  if (path.toLowerCase().endsWith('.xlsx')) {
    const sheet = await parseXlsx(path);
    return { headers: sheet.headers, rows: { async *[Symbol.asyncIterator]() { yield* sheet.rows; } } };
  }
  const first = csvCells(path);
  const headerRow = (await first.next()).value as string[] | undefined;
  await first.return(undefined);
  const seenHeaders = new Set<string>();
  const headersByColumn = (headerRow ?? []).map(raw => {
    const normalized = String(raw ?? '').replace(/^\uFEFF/, '');
    if (!normalized.trim()) return '';
    let header = normalized, suffix = 0;
    while (seenHeaders.has(header)) header = `${normalized}_${++suffix}`;
    seenHeaders.add(header);
    return header;
  });
  const headers = headersByColumn.filter(Boolean);
  if (!headers.length) throw new Error(`CSV file ${path} has no header row.`);
  return { headers, rows: { async *[Symbol.asyncIterator]() {
    let index = -1;
    for await (const cells of csvCells(path)) {
      index += 1;
      if (index === 0) continue;
      if (cells.length !== headersByColumn.length) throw new Error(`CSV file ${path}: row ${index + 1} has ${cells.length} columns; expected ${headersByColumn.length}. Check for missing or extra delimiters.`);
      const record: Record<string, string> = Object.create(null);
      headersByColumn.forEach((header, column) => { if (header) record[header] = String(cells[column] ?? ''); });
      yield record;
    }
  } } };
}

/**
 * Consume one 64 KiB chunk at a time. Papa's pause stops its parser, not the
 * underlying fs stream: its streamer can queue chunks while a consumer awaits
 * I/O. The production row consumer only does synchronous SQLite work between
 * yields. If it starts awaiting I/O, also pause/resume the source stream here
 * and test slow-consumer memory before relying on this bound.
 */
async function* csvCells(path: string): AsyncGenerator<string[]> {
  const source = createReadStream(path, { encoding: 'utf8', highWaterMark: 64 * 1024 });
  let parser: Papa.Parser | undefined, pending: string[][] | undefined, failure: Error | undefined;
  let done = false;
  let parsedRows = 0;
  let wake: (() => void) | undefined;
  Papa.parse<string[]>(source, {
    // Keep empty records until after counting: Papa quote errors use the raw
    // chunk row index, before its skipEmptyLines filtering.
    header: false, skipEmptyLines: false,
    delimiter(input) {
      // Delimiter guessing must still ignore blanks, as the collecting parser
      // did. Counting raw records below must not change that heuristic.
      const guess = Papa.parse(input, { skipEmptyLines: 'greedy', preview: 10 });
      const error = guess.errors.find(error => error.code === 'UndetectableDelimiter');
      if (error) failure = new Error(`Could not parse CSV file ${path}: ${error.message}`);
      return guess.meta.delimiter;
    },
    chunk(result, handle) {
      parser = handle;
      handle.pause();
      if (result.errors.length) {
        const first = result.errors[0];
        const location = first.row === undefined ? '' : ` (data row ${parsedRows + first.row + 1})`;
        failure = new Error(`Could not parse CSV file ${path}: ${first.message}${location}`);
      }
      parsedRows += result.data.length;
      pending = result.data.filter(cells => cells.join('').trim().length > 0);
      wake?.();
    },
    complete() { done = true; wake?.(); },
    error(error) { failure = error; done = true; wake?.(); },
  });
  try {
    for (;;) {
      if (!pending && !done && !failure) await new Promise<void>(resolve => { wake = resolve; });
      wake = undefined;
      if (failure) throw failure;
      if (pending) {
        const rows = pending; pending = undefined;
        yield* rows;
        parser?.resume();
      } else if (done) return;
    }
  } finally { parser?.abort(); source.destroy(); }
}

async function parseCsv(path: string): Promise<ParsedSheet> {
  const sheet = await streamSpreadsheet(path);
  const rows: Record<string, string>[] = [];
  for await (const row of sheet.rows) rows.push(row);
  return { headers: sheet.headers, rows };
}

async function parseXlsx(path: string): Promise<ParsedSheet> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(path);
  const worksheet = workbook.worksheets[0];
  if (!worksheet) {
    throw new Error(`XLSX file ${path} contains no worksheets.`);
  }
  const sheet = worksheetToSheet(worksheet);
  if (!sheet) {
    throw new Error(`XLSX file ${path}: the first row of worksheet "${worksheet.name}" has no headers.`);
  }
  return sheet;
}

/** A worksheet's name plus its parsed contents. */
export interface ParsedWorksheet extends ParsedSheet {
  name: string;
}

/** Every worksheet with a header row, in workbook order; sheets without one are skipped. */
export async function parseXlsxSheets(path: string): Promise<ParsedWorksheet[]> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(path);
  const sheets: ParsedWorksheet[] = [];
  for (const worksheet of workbook.worksheets) {
    const sheet = worksheetToSheet(worksheet);
    if (sheet) sheets.push({ name: worksheet.name, ...sheet });
  }
  return sheets;
}

/** Null when the first row has no headers. */
function worksheetToSheet(worksheet: ExcelJS.Worksheet): ParsedSheet | null {
  const headerRow = worksheet.getRow(1);
  const headersByColumn = new Map<number, string>();
  for (let column = 1; column <= headerRow.cellCount; column += 1) {
    const header = cellString(headerRow.getCell(column)).trim();
    if (header.length > 0) {
      headersByColumn.set(column, header);
    }
  }
  if (headersByColumn.size === 0) {
    return null;
  }

  const rows: Array<Record<string, string>> = [];
  worksheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) {
      return;
    }
    const record: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const [column, header] of headersByColumn) {
      record[header] = cellString(row.getCell(column));
    }
    rows.push(record);
  });

  return { headers: [...headersByColumn.values()], rows };
}

function cellString(cell: ExcelJS.Cell): string {
  // Date cells convert deterministically instead of through the cell's
  // display format, which is locale-dependent.
  if (cell.value instanceof Date) {
    return cell.value.toISOString().replace(/\.000Z$/, 'Z');
  }
  return cell.text ?? '';
}
