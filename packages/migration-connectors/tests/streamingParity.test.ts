import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { AMP_CONTENT_TABLES } from '@alga-psa/migration-spec';
import { AmpSqliteReader } from '@alga-psa/migration-sdk';
import * as engine from '../src/csv/engine';
import { convertSpreadsheets } from '../src/csv/convert';
import { connectwisePsaCsvConnector } from '../src/connectwise';
import { mspManagerODataConnector } from '../src/mspmanager';

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');

function records(path: string) {
  const reader = new AmpSqliteReader(path);
  try {
    // A table newer than the version a package declares is left out of it.
    const present = reader.tableNames();
    return JSON.stringify(Object.fromEntries([...AMP_CONTENT_TABLES, 'package_diagnostics' as const]
      .filter(table => present.includes(table)).map(table => [table, reader.allRows(table)])));
  } finally { reader.close(); }
}

describe('T013 streaming parity', () => {
  for (const kind of ['connectwise', 'mspmanager', 'csv'] as const) it(`preserves byte-identical records, identities and diagnostics for ${kind}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'amp-parity-mc3-'));
    const fixture = join(fixturesDir, kind);
    const produce = async (outputPath: string) => kind === 'csv'
      ? convertSpreadsheets({ ...JSON.parse(await readFile(join(fixture, 'convert-config.json'), 'utf8')), outputPath }, fixture)
      : (kind === 'connectwise' ? connectwisePsaCsvConnector : mspManagerODataConnector).produce({ inputDir: fixture, outputPath, namespace: 'parity' });
    try {
      const streaming = await produce(join(directory, 'stream.amp'));
      // The retained one-shot engine is the previous collecting path. Feed it
      // exactly the same connector inputs to catch batching/identity drift.
      const spy = vi.spyOn(engine, 'appendEntityRows').mockImplementation(async (builder, inputs, namespace, diagnostics) => {
        const collected = [];
        for await (const input of inputs) {
          const rows = [];
          for await (const row of input.rows) rows.push(row);
          collected.push({ ...input, rows });
        }
        const built = engine.buildEntityRows(collected, namespace, diagnostics);
        for (const [table, rows] of Object.entries(built.entityRows)) builder.appendRows(table as any, rows as any);
        builder.appendRows('custom_field_values', built.customFieldValues as any);
        return built.rowCounts;
      });
      let legacy;
      try { legacy = await produce(join(directory, 'legacy.amp')); } finally { spy.mockRestore(); }
      expect(records(join(directory, 'stream.amp'))).toBe(records(join(directory, 'legacy.amp')));
      expect(streaming.manifest.content_sha256).toBe(legacy.manifest.content_sha256);
      expect(JSON.stringify(streaming.diagnostics)).toBe(JSON.stringify(legacy.diagnostics));
      expect(streaming.rowCounts).toEqual(legacy.rowCounts);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});
