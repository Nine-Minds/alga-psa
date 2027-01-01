import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import AdmZip from 'adm-zip';
import { AMP_210_TABLES, AMP_211_TABLES, AMP_212_TABLES, AMP_213_TABLES, AMP_27_TABLES, AMP_28_TABLES, AMP_29_TABLES, AMP_BILLING_TABLES, AMP_ENTITY_TABLES, AMP_LIMITS } from '@alga-psa/migration-spec';
import { canonicalAttachmentsSha256 } from '../src/builder';
import {
  AmpPackageBuilder,
  AmpSqliteReader,
  buildSamplePackage,
  checkProducerConformance,
  sampleEntityRows,
  sampleManifest,
  validateAmpPackage,
} from '../src/index';

// Writing an older format drops every newer column one ALTER TABLE at a time.
const DOWNGRADE_TIMEOUT_MS = 30_000;
const workDir = mkdtempSync(join(tmpdir(), 'amp-sdk-'));
let fileCounter = 0;

function nextPath(): string {
  fileCounter += 1;
  return join(workDir, `package-${fileCounter}.amp`);
}

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

describe('AMP package round trip', () => {
  it('builds a package independently of server code and validates cleanly', () => {
    const path = nextPath();
    const manifest = buildSamplePackage(path);
    expect(manifest.content_sha256).toMatch(/^[0-9a-f]{64}$/);

    const result = validateAmpPackage(path);
    expect(result.diagnostics).toEqual([]);
    expect(result.valid).toBe(true);
    expect(result.manifest?.package_id).toBe('amp-sample-package');
    for (const table of AMP_ENTITY_TABLES) {
      expect(result.rowCounts[table]).toBe(sampleEntityRows()[table]?.length ?? 0);
    }
  });

  it('round trips core contracts and technician time and enforces their references', () => {
    const rows = sampleEntityRows();
    const identity = { source_record_id: '12', external_identifier_namespace: 'fixture' };
    rows.contracts = [{ ...identity, package_record_id: 'agreement', organization_package_record_id: 'org-acme',
      name: 'Support', starts_on: '2026-01-01', extension_json: '{"rate_minor":1000}' }];
    rows.time_entries = [{ ...identity, package_record_id: 'work', ticket_package_record_id: 'ticket-1001',
      technician_email: 'staff@example.org', starts_at: '2026-01-01T10:00:00Z', duration_minutes: 15, billable: 1 }];
    const path = nextPath();
    new AmpPackageBuilder(path).write(sampleManifest(), rows);
    const result = validateAmpPackage(path);
    expect(result.diagnostics).toEqual([]);
    expect(result.manifest?.format_version).toBe('2.13.0');
    const reader = new AmpSqliteReader(path);
    try {
      expect(reader.allRows('contracts')[0]).toMatchObject(rows.contracts[0]);
      expect(reader.allRows('time_entries')[0]).toMatchObject(rows.time_entries[0]);
    } finally { reader.close(); }
    const invalid = nextPath();
    new AmpPackageBuilder(invalid).write(sampleManifest(), { contracts: rows.contracts, time_entries: rows.time_entries });
    expect(validateAmpPackage(invalid).diagnostics.map(d => d.table)).toEqual(expect.arrayContaining(['contracts', 'time_entries']));
  });

  it.each([
    ['2026-02-29', null, 'starts_on'],
    ['2026-02-28', '2026-01-01', 'ends_on'],
  ])('rejects unusable draft dates %s to %s before apply', (starts_on, ends_on, field) => {
    const path = nextPath();
    const rows = sampleEntityRows();
    rows.contracts = [{ package_record_id: 'agreement', source_record_id: '12', external_identifier_namespace: 'fixture',
      organization_package_record_id: 'org-acme', name: 'Support', starts_on, ends_on }];
    new AmpPackageBuilder(path).write(sampleManifest(), rows);
    expect(validateAmpPackage(path).diagnostics).toContainEqual(expect.objectContaining({
      code: 'AMP_INVALID_VALUE', table: 'contracts', field,
      messageCode: field === 'starts_on' ? 'CONTRACT_DATE_INVALID' : 'CONTRACT_DATE_ORDER',
    }));
  });

  it.each([
    ['starts_at', '2026-02-30T10:00:00Z'],
    ['ends_at', '2026-02-29T11:00:00.123Z'],
    ['starts_at', '2026-02-28T24:00:00Z'],
  ])('rejects a normalized time entry %s of %s before apply', (field, timestamp) => {
    const path = nextPath();
    const rows = sampleEntityRows();
    rows.time_entries = [{ package_record_id: 'work', source_record_id: '12', external_identifier_namespace: 'fixture',
      ticket_package_record_id: 'ticket-1001', starts_at: '2026-02-28T10:00:00Z', [field]: timestamp }];
    new AmpPackageBuilder(path).write(sampleManifest(), rows);
    expect(validateAmpPackage(path).diagnostics).toContainEqual(expect.objectContaining({
      code: 'AMP_INVALID_VALUE', table: 'time_entries', field, messageCode: 'TIME_ENTRY_INTERVAL_INVALID',
    }));
  });

  it('reports one finding for each bad date', () => {
    const path = nextPath();
    const rows = sampleEntityRows();
    const identity = { source_record_id: '12', external_identifier_namespace: 'fixture' };
    rows.contracts = [{ ...identity, package_record_id: 'agreement', organization_package_record_id: 'org-acme',
      name: 'Support', starts_on: '2026-02-31', ends_on: '2026-02-28' }];
    rows.projects = [{ ...identity, package_record_id: 'project', organization_package_record_id: 'org-acme',
      name: 'Rollout', state_package_record_id: 'state', starts_on: 'soon' }] as never;
    rows.time_entries = ['2026-02-30T10:00:00Z', '2026-02-27T10:99:00Z', 'soon'].map((starts_at, index) => ({
      ...identity, package_record_id: `work-${index}`, source_record_id: String(index), ticket_package_record_id: 'ticket-1001',
      starts_at, ends_at: '2026-02-28T10:00:00Z' }));
    new AmpPackageBuilder(path).write(sampleManifest(), rows);
    const dates = validateAmpPackage(path).diagnostics.filter(d => /^(starts|ends)_/.test(d.field ?? ''));
    expect(dates.map(d => [d.table, d.recordId, d.field])).toEqual(expect.arrayContaining([
      ['projects', 'project', 'starts_on'], ['contracts', 'agreement', 'starts_on'],
      ['time_entries', 'work-0', 'starts_at'], ['time_entries', 'work-1', 'starts_at'], ['time_entries', 'work-2', 'starts_at'],
    ]));
    expect(dates).toHaveLength(5);
  });

  it('distinguishes duration and interval findings while retaining CLI messages', () => {
    const path = nextPath();
    const rows = sampleEntityRows();
    rows.time_entries = [{ package_record_id: 'work', source_record_id: '12', external_identifier_namespace: 'fixture',
      ticket_package_record_id: 'ticket-1001', starts_at: '2026-02-01T11:00:00Z', ends_at: '2026-02-01T10:00:00Z',
      duration_minutes: -1 }];
    new AmpPackageBuilder(path).write(sampleManifest(), rows);
    expect(validateAmpPackage(path).diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ messageCode: 'TIME_ENTRY_DURATION_INVALID', message: 'Invalid time entry duration.' }),
      expect.objectContaining({ messageCode: 'TIME_ENTRY_INTERVAL_INVALID', message: 'Invalid time entry interval.' }),
    ]));
  });

  it('reads rows back through the reader seam in deterministic batches', () => {
    const path = nextPath();
    buildSamplePackage(path);
    const reader = new AmpSqliteReader(path);
    try {
      const organizations = reader.allRows('organizations');
      expect(organizations).toHaveLength(1);
      expect(organizations[0].name).toBe('Acme Managed Networks');
      expect([...reader.readRows('tickets', 1)]).toHaveLength(1);
    } finally {
      reader.close();
    }
  });

  it('passes producer conformance for the claimed coverage', () => {
    const path = nextPath();
    buildSamplePackage(path);
    const report = checkProducerConformance(path, {
      expectedCounts: { organizations: 1, tickets: 1, assets: 1 },
    });
    expect(report.countMismatches).toEqual([]);
    expect(report.conformant).toBe(true);
  });

  it('packages attachment bytes by digest and validates their owner and canonical index', () => {
    const path = nextPath();
    const blob = Buffer.from('customer document bytes');
    const blobPath = join(workDir, 'attachment.bin');
    writeFileSync(blobPath, blob);
    const sha256 = createHash('sha256').update(blob).digest('hex');
    const rows = sampleEntityRows();
    rows.attachments = [{
      package_record_id: 'attachment-1', entity_type: 'assets',
      entity_package_record_id: String(rows.assets![0].package_record_id),
      sha256, size: blob.length, media_type: 'application/octet-stream', file_name: '../../source-name.bin',
    }];
    new AmpPackageBuilder(path).write(sampleManifest(), rows, [{ sha256, size: blob.length, filePath: blobPath }]);
    expect(validateAmpPackage(path).valid).toBe(true);
    const reader = new AmpSqliteReader(path);
    try {
      expect(readFileSync(reader.attachmentPath(sha256)!)).toEqual(blob);
    } finally { reader.close(); }
  });
  it('writes a multi-row package cleanly inside a single non-WAL SQLite transaction without sidecars', () => {
    const path = nextPath();
    const assets = Array.from({ length: 200 }, (_, i) => {
      const id = String(i).padStart(3, '0');
      return {
        package_record_id: `ast-${id}`,
        source_record_id: `src-ast-${id}`,
        external_identifier_namespace: 'fixture:batch-1',
        organization_package_record_id: 'org-acme',
        name: `Workstation-${id}`,
        asset_type_name: 'Workstation',
        serial_number: `SN-BATCH-${id}`,
        asset_tag: `TAG-BATCH-${id}`,
      };
    });
    const base = sampleEntityRows();
    new AmpPackageBuilder(path).write(sampleManifest({ package_id: 'amp-batch-tx' }), {
      organizations: base.organizations,
      assets,
    });

    const validation = validateAmpPackage(path);
    expect(validation.valid).toBe(true);
    expect(validation.rowCounts.assets).toBe(200);

    const zip = new AdmZip(path);
    const entryNames = zip.getEntries().map((entry) => entry.entryName);
    expect(entryNames).toEqual(['data.sqlite']);
    const sqliteBytes = zip.readFile('data.sqlite');
    if (!sqliteBytes) throw new Error('Expected data.sqlite entry in ZIP');
    // Legacy journal format (1, 1) — not WAL (2, 2) so read-only readers need no sidecars.
    expect([sqliteBytes[18], sqliteBytes[19]]).toEqual([1, 1]);

    const reader = new AmpSqliteReader(path);
    try {
      const readAssets = reader.allRows('assets');
      expect(readAssets).toHaveLength(200);
      expect(readAssets[199].asset_tag).toBe('TAG-BATCH-199');
    } finally {
      reader.close();
    }
  });
});

describe('AMP builder allowlisting', () => {
  it('rejects non-allowlisted tables', () => {
    const builder = new AmpPackageBuilder(nextPath());
    expect(() =>
      builder.write(sampleManifest(), { evil_table: [{ package_record_id: 'x' }] } as never)
    ).toThrow(/non-allowlisted table/);
  });

  it('rejects non-allowlisted columns', () => {
    const builder = new AmpPackageBuilder(nextPath());
    expect(() =>
      builder.write(sampleManifest(), {
        organizations: [
          {
            package_record_id: 'org-1',
            source_record_id: 's1',
            external_identifier_namespace: 'ns',
            name: 'A',
            sneaky_column: 'x',
          } as never,
        ],
      })
    ).toThrow(/not allowlisted/);
  });
});

describe('AMP validator attacks', () => {
  function buildWith(mutate: (path: string) => void): ReturnType<typeof validateAmpPackage> {
    const path = nextPath();
    buildSamplePackage(path);
    mutate(path);
    return validateAmpPackage(path);
  }

  const testRequire = createRequire(import.meta.url);

  interface RawSqlite {
    DatabaseSync: new (path: string) => {
      exec(sql: string): void;
      prepare(sql: string): { run(...params: unknown[]): unknown };
      close(): void;
    };
  }

  function rawDb(path: string) {
    const { DatabaseSync } = testRequire('node:sqlite') as RawSqlite;
    const zip = new AdmZip(path);
    const databasePath = join(workDir, `mutation-${++fileCounter}.sqlite`);
    writeFileSync(databasePath, zip.readFile('data.sqlite')!);
    const db = new DatabaseSync(databasePath);
    return {
      exec: (sql: string) => db.exec(sql),
      prepare: (sql: string) => db.prepare(sql),
      close: () => {
        db.close();
        zip.updateFile('data.sqlite', readFileSync(databasePath));
        zip.writeZip(path);
        unlinkSync(databasePath);
      },
    };
  }

  // A package from before 2.7 has none of the billing tables.
  function dropBilling(db: { exec(sql: string): void }) {
    for (const table of [...AMP_BILLING_TABLES, ...AMP_210_TABLES, ...AMP_213_TABLES]) db.exec(`DROP TABLE ${table}`);
  }

  it('rejects a file that is not SQLite', () => {
    const path = nextPath();
    writeFileSync(path, 'name,external_id\nrouter,1\n');
    const result = validateAmpPackage(path);
    expect(result.valid).toBe(false);
    expect(result.diagnostics.map((d) => d.code)).toContain('AMP_NOT_SQLITE');
  });

  it('reports a missing file', () => {
    const result = validateAmpPackage(join(workDir, 'does-not-exist.amp'));
    expect(result.diagnostics.map((d) => d.code)).toEqual(['AMP_FILE_NOT_FOUND']);
  });

  it('accepts a 2.2 package without the new core tables', () => {
    const result = buildWith(path => {
      const db = rawDb(path);
      db.exec("UPDATE amp_manifest SET format_version = '2.2.0'; DROP TABLE contracts; DROP TABLE time_entries");
      dropBilling(db);
      db.close();
    });
    expect(result.diagnostics).toEqual([]);
    expect(result.valid).toBe(true);
  });

  it.each([
    ['2.0.0', 'contracts', 'time_entries'],
    ['2.1.4', 'time_entries', 'contracts'],
    ['2.2.9', 'contracts', 'time_entries'],
  ])('rejects a %s manifest even when %s is empty', (version, table, other) => {
    const result = buildWith(path => {
      const db = rawDb(path);
      db.prepare('UPDATE amp_manifest SET format_version = ?').run(version);
      db.exec(`DROP TABLE ${other}`);
      dropBilling(db);
      db.close();
    });
    expect(result.valid).toBe(false);
    expect(result.diagnostics).toEqual([expect.objectContaining({
      code: 'AMP_INVALID_MANIFEST', messageCode: 'AMP_23_REQUIRED', table, field: 'format_version',
    })]);
  });

  it('refuses to discard contract rows when building a legacy package', () => {
    expect(() => new AmpPackageBuilder(nextPath()).write(sampleManifest({ format_version: '2.2.0' }), {
      contracts: [{ package_record_id: 'draft', source_record_id: '1', external_identifier_namespace: 'fixture',
        name: 'Support', organization_package_record_id: 'org' }],
    })).toThrow(/contracts.*2.3.0/);
  });

  it('reports a newer version before the unfamiliar tables it introduces', () => {
    const result = buildWith(path => {
      const db = rawDb(path);
      db.exec("UPDATE amp_manifest SET format_version = '2.20.0'; CREATE TABLE future_entity (name TEXT)");
      db.close();
    });
    expect(result.valid).toBe(false);
    expect(result.diagnostics.map(d => d.code)).toEqual(['AMP_UNSUPPORTED_VERSION', 'AMP_UNKNOWN_TABLE']);
  });

  it('rejects a package with an unknown table', () => {
    const result = buildWith((path) => {
      const db = rawDb(path);
      db.exec('CREATE TABLE exfiltration (payload TEXT)');
      db.close();
    });
    expect(result.valid).toBe(false);
    expect(result.diagnostics.map((d) => d.code)).toContain('AMP_UNKNOWN_TABLE');
  });

  it('rejects a package containing a trigger', () => {
    const result = buildWith((path) => {
      const db = rawDb(path);
      db.exec(
        'CREATE TRIGGER evil AFTER INSERT ON organizations BEGIN DELETE FROM organizations; END'
      );
      db.close();
    });
    expect(result.valid).toBe(false);
    expect(result.diagnostics.map((d) => d.code)).toContain('AMP_FORBIDDEN_SQLITE_OBJECT');
  });

  it('rejects a package containing a view', () => {
    const result = buildWith((path) => {
      const db = rawDb(path);
      db.exec('CREATE VIEW spy AS SELECT * FROM organizations');
      db.close();
    });
    expect(result.valid).toBe(false);
    expect(result.diagnostics.map((d) => d.code)).toContain('AMP_FORBIDDEN_SQLITE_OBJECT');
  });

  it('rejects unsafe ZIP entries before using their paths', () => {
    const path = nextPath();
    buildSamplePackage(path);
    const zip = new AdmZip(path);
    zip.addFile('../outside', Buffer.from('must not be extracted'));
    zip.writeZip(path);
    expect(validateAmpPackage(path).valid).toBe(false);
  });

  it('rejects declared attachment sizes above the cap before inflating them', () => {
    const path = nextPath(); buildSamplePackage(path);
    const zip = new AdmZip(path), name = `attachments/aa/${'a'.repeat(64)}`;
    zip.addFile(name, Buffer.from('small compressed body'));
    const bytes = zip.toBuffer();
    for (let offset = 0; offset < bytes.length - 46; offset++) {
      if (bytes.readUInt32LE(offset) !== 0x02014b50) continue;
      const length = bytes.readUInt16LE(offset + 28);
      if (bytes.subarray(offset + 46, offset + 46 + length).toString() === name) bytes.writeUInt32LE(AMP_LIMITS.attachmentBytes + 1, offset + 24);
    }
    writeFileSync(path, bytes);
    expect(validateAmpPackage(path).diagnostics).toContainEqual(expect.objectContaining({ code: 'AMP_LIMIT_EXCEEDED' }));
  });

  it('rejects symlink entries and unindexed directory entries', () => {
    for (const directory of [false, true]) {
      const path = nextPath(); buildSamplePackage(path);
      const zip = new AdmZip(path), name = directory ? 'attachments/' : `attachments/aa/${'a'.repeat(64)}`;
      zip.addFile(name, Buffer.from('target'));
      if (!directory) zip.getEntry(name)!.header.attr = 0xa1ff0000;
      zip.writeZip(path);
      expect(validateAmpPackage(path).valid).toBe(false);
    }
  });

  it('protects custom-field business values with the package content digest', () => {
    const result = buildWith(path => {
      const db = rawDb(path);
      db.exec("UPDATE custom_field_values SET value_json = '123'"); db.close();
    });
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'AMP_HASH_MISMATCH' }));
  });

  it('rejects attachment bytes whose content no longer matches the indexed digest', () => {
    const path = nextPath(), blobPath = join(workDir, 'tamper-source.bin');
    const bytes = Buffer.from('verified attachment'), sha256 = createHash('sha256').update(bytes).digest('hex');
    writeFileSync(blobPath, bytes);
    const rows = sampleEntityRows();
    rows.attachments = [{ package_record_id: 'attachment-tamper', entity_type: 'assets', entity_package_record_id: 'asset-fw-1', sha256, size: bytes.length }];
    new AmpPackageBuilder(path).write(sampleManifest(), rows, [{ sha256, size: bytes.length, filePath: blobPath }]);
    const zip = new AdmZip(path);
    zip.updateFile(`attachments/${sha256.slice(0, 2)}/${sha256}`, Buffer.from('tampered'));
    zip.writeZip(path);
    expect(validateAmpPackage(path).valid).toBe(false);
  });

  it('rejects an indexed attachment size mismatch even when the canonical index hash is recomputed', () => {
    const path = nextPath(), blobPath = join(workDir, 'size-source.bin');
    const bytes = Buffer.from('size must match actual bytes'), sha256 = createHash('sha256').update(bytes).digest('hex');
    writeFileSync(blobPath, bytes);
    const rows = sampleEntityRows();
    rows.attachments = [{ package_record_id: 'attachment-size', entity_type: 'assets', entity_package_record_id: 'asset-fw-1', sha256, size: bytes.length }];
    new AmpPackageBuilder(path).write(sampleManifest(), rows, [{ sha256, size: bytes.length, filePath: blobPath }]);
    const db = rawDb(path);
    db.prepare('UPDATE attachments SET size = ? WHERE package_record_id = ?').run(bytes.length + 1, 'attachment-size');
    db.prepare('UPDATE amp_manifest SET attachments_sha256 = ?').run(canonicalAttachmentsSha256([{ sha256, size: bytes.length + 1 }]));
    db.close();
    const result = validateAmpPackage(path);
    expect(result.valid).toBe(false);
    expect(result.diagnostics.some((diagnostic) => diagnostic.message.includes('size does not match'))).toBe(true);
  });

  it('rejects a builder attachment index whose size differs from supplied bytes', () => {
    const path = nextPath(), blobPath = join(workDir, 'builder-size-source.bin');
    const bytes = Buffer.from('builder checks indexed sizes'), sha256 = createHash('sha256').update(bytes).digest('hex');
    writeFileSync(blobPath, bytes);
    const rows = sampleEntityRows();
    rows.attachments = [{ package_record_id: 'attachment-size-builder', entity_type: 'assets', entity_package_record_id: 'asset-fw-1', sha256, size: bytes.length + 1 }];
    expect(() => new AmpPackageBuilder(path).write(sampleManifest(), rows, [{ sha256, size: bytes.length, filePath: blobPath }])).toThrow(/index and ZIP content/);
  });

  it('permits anonymous exclusion records for omitted private entities', () => {
    const path = nextPath();
    const rows = sampleEntityRows();
    rows.exclusions = [{ package_record_id: 'private-comment-1', entity_type: null, entity_package_record_id: null, reason: 'msp_private', detail: 'One private comment omitted without identifying it.' }];
    new AmpPackageBuilder(path).write(sampleManifest(), rows);
    expect(validateAmpPackage(path).valid).toBe(true);
  });

  it('accepts AMP 2.0/2.1 packages whose assets table omits the additive asset_tag column', () => {
    const path = nextPath();
    buildSamplePackage(path);
    const db = rawDb(path);
    db.exec('ALTER TABLE assets DROP COLUMN asset_tag');
    db.close();
    const result = validateAmpPackage(path);
    expect(result.diagnostics.some((d) => d.code === 'AMP_SCHEMA_MISMATCH')).toBe(false);

    const reader = new AmpSqliteReader(path);
    try {
      const assets = reader.allRows('assets');
      expect(assets).toHaveLength(1);
      expect(assets[0].name).toBe('Edge Firewall');
    } finally {
      reader.close();
    }
  });

  // The shape ConnectWise and MSP Manager imports wrote under 2.3.
  it('accepts a 2.3 package with contracts and time entries', () => {
    const path = nextPath();
    const rows = sampleEntityRows();
    const identity = { source_record_id: '12', external_identifier_namespace: 'connectwise:acme' };
    rows.contracts = [{ ...identity, package_record_id: 'agreement', organization_package_record_id: 'org-acme',
      name: 'Support', status: 'Active', starts_on: '2026-01-01', ends_on: '2026-12-31', billing_frequency: 'monthly', currency: 'USD' }];
    rows.time_entries = [{ ...identity, package_record_id: 'work', ticket_package_record_id: 'ticket-1001',
      technician_email: 'staff@example.org', starts_at: '2026-01-01T10:00:00Z', duration_minutes: 15, billable: 1 }];
    new AmpPackageBuilder(path).write(sampleManifest({ format_version: '2.3.0', source_system: 'connectwise-psa' }), rows);
    const db = rawDb(path);
    const added = {
      people: ['principal_type', 'contact_package_record_id', 'inactive'],
      services: ['billing_method', 'default_rate', 'tax_rate_package_record_id', 'category_package_record_id',
        'available_from_package_record_id', 'available_from', 'available_requested_active'],
      time_records: ['billing_mode', 'invoiced', 'contract_line_source', 'billable_minutes', 'service_package_record_id',
        'contract_line_package_record_id', 'tax_region', 'tax_rate_package_record_id', 'work_item_kind',
        'calendar_entry_package_record_id', 'interaction_package_record_id'],
    };
    for (const [table, columns] of Object.entries(added)) {
      for (const column of columns) db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    }
    db.close();
    const result = validateAmpPackage(path);
    expect(result).toMatchObject({ valid: true, diagnostics: [], rowCounts: { contracts: 1, time_entries: 1 } });
    const reader = new AmpSqliteReader(path);
    try {
      expect(reader.tableNames()).not.toEqual(expect.arrayContaining(['billing_contracts']));
      expect([...reader.columnNames('contracts')].sort()).toEqual([
        'billing_frequency', 'created_at', 'currency', 'description', 'ends_on', 'extension_json', 'external_identifier_namespace',
        'name', 'organization_package_record_id', 'package_record_id', 'source_record_id', 'starts_on', 'status', 'updated_at',
      ]);
      expect(reader.allRows('contracts')[0]).toMatchObject(rows.contracts[0]);
    } finally { reader.close(); }
  });

  it.each(['2.2.0', '2.3.0', '2.6.0'])('rejects an empty billing table in a %s package', version => {
    const result = buildWith(path => {
      const db = rawDb(path);
      db.prepare('UPDATE amp_manifest SET format_version = ?').run(version);
      for (const table of [...AMP_BILLING_TABLES, ...AMP_210_TABLES, ...AMP_213_TABLES]) if (table !== 'billing_contracts') db.exec(`DROP TABLE ${table}`);
      if (version === '2.2.0') db.exec('DROP TABLE contracts; DROP TABLE time_entries');
      db.close();
    });
    expect(result.valid).toBe(false);
    expect(result.diagnostics).toEqual([expect.objectContaining({
      code: 'AMP_INVALID_MANIFEST', messageCode: 'AMP_27_REQUIRED', table: 'billing_contracts', field: 'format_version',
    })]);
  });

  it('refuses to discard billing rows when building a 2.3 package', () => {
    expect(() => new AmpPackageBuilder(nextPath()).write(sampleManifest({ format_version: '2.3.0' }), {
      billing_contracts: [{ package_record_id: 'c', source_record_id: 'c', external_identifier_namespace: 'alga:source', name: 'Support' }],
    })).toThrow(/billing_contracts.*2.7.0/);
  });

  it.each(['2.6.0', '2.7.0'])('rejects an empty stock table in a %s package', version => {
    const result = buildWith(path => {
      const db = rawDb(path);
      db.prepare('UPDATE amp_manifest SET format_version = ?').run(version);
      for (const table of [...AMP_28_TABLES, ...AMP_29_TABLES, ...AMP_210_TABLES, ...AMP_211_TABLES, ...AMP_212_TABLES, ...AMP_213_TABLES]) if (table !== 'inventory_movements') db.exec(`DROP TABLE ${table}`);
      if (version === '2.6.0') for (const table of AMP_27_TABLES) db.exec(`DROP TABLE ${table}`);
      db.close();
    });
    expect(result.diagnostics).toEqual([expect.objectContaining({
      code: 'AMP_INVALID_MANIFEST', messageCode: 'AMP_28_REQUIRED', table: 'inventory_movements', field: 'format_version',
    })]);
  });

  it('rejects an empty contract detail table in a 2.8.0 package', () => {
    const result = buildWith(path => {
      const db = rawDb(path);
      db.prepare('UPDATE amp_manifest SET format_version = ?').run('2.8.0');
      for (const table of [...AMP_29_TABLES, ...AMP_210_TABLES, ...AMP_211_TABLES, ...AMP_212_TABLES, ...AMP_213_TABLES]) if (table !== 'bucket_usage') db.exec(`DROP TABLE ${table}`);
      db.close();
    });
    expect(result.diagnostics).toEqual([expect.objectContaining({
      code: 'AMP_INVALID_MANIFEST', messageCode: 'AMP_29_REQUIRED', table: 'bucket_usage', field: 'format_version',
    })]);
  });

  it('rejects an empty tag table in a 2.9.0 package', () => {
    const result = buildWith(path => {
      const db = rawDb(path);
      db.prepare('UPDATE amp_manifest SET format_version = ?').run('2.9.0');
      for (const table of [...AMP_210_TABLES, ...AMP_211_TABLES, ...AMP_212_TABLES, ...AMP_213_TABLES]) if (table !== 'tags') db.exec(`DROP TABLE ${table}`);
      db.close();
    });
    expect(result.diagnostics).toEqual([expect.objectContaining({
      code: 'AMP_INVALID_MANIFEST', messageCode: 'AMP_210_REQUIRED', table: 'tags', field: 'format_version',
    })]);
  });

  it('rejects an empty contract template table in a 2.10.0 package', () => {
    const result = buildWith(path => {
      const db = rawDb(path);
      db.prepare('UPDATE amp_manifest SET format_version = ?').run('2.10.0');
      for (const table of [...AMP_211_TABLES, ...AMP_212_TABLES, ...AMP_213_TABLES]) if (table !== 'contract_templates') db.exec(`DROP TABLE ${table}`);
      db.close();
    });
    expect(result.diagnostics).toEqual([expect.objectContaining({
      code: 'AMP_INVALID_MANIFEST', messageCode: 'AMP_211_REQUIRED', table: 'contract_templates', field: 'format_version',
    })]);
  });

  it('rejects an empty marketplace pricing table in a 2.11.0 package', () => {
    const result = buildWith(path => {
      const db = rawDb(path);
      db.prepare('UPDATE amp_manifest SET format_version = ?').run('2.11.0');
      for (const table of [...AMP_212_TABLES, ...AMP_213_TABLES]) if (table !== 'marketplace_pricing_policies') db.exec(`DROP TABLE ${table}`);
      db.close();
    });
    expect(result.diagnostics).toEqual([expect.objectContaining({
      code: 'AMP_INVALID_MANIFEST', messageCode: 'AMP_212_REQUIRED', table: 'marketplace_pricing_policies', field: 'format_version',
    })]);
  });

  it('rejects an empty audit table in a 2.12.0 package', () => {
    const result = buildWith(path => {
      const db = rawDb(path);
      db.prepare('UPDATE amp_manifest SET format_version = ?').run('2.12.0');
      db.close();
    });
    expect(result.diagnostics).toEqual([expect.objectContaining({
      code: 'AMP_INVALID_MANIFEST', messageCode: 'AMP_213_REQUIRED', table: 'audit_entries', field: 'format_version',
    })]);
  });

  it('writes a 2.12 package a 2.12 reader can open, and never drops an audit entry to do so', () => {
    const row = (id: string) => ({ package_record_id: id, source_record_id: id, external_identifier_namespace: 'alga:source' });
    const path = nextPath();
    const rows = { organizations: [{ ...row('o'), name: 'Acme' }] };
    new AmpPackageBuilder(path).write(sampleManifest({ format_version: '2.12.0' }), rows);
    expect(validateAmpPackage(path)).toMatchObject({ valid: true, diagnostics: [], rowCounts: { organizations: 1 } });
    const reader = new AmpSqliteReader(path);
    try { expect(reader.tableNames()).not.toContain('audit_entries'); } finally { reader.close(); }
    expect(() => new AmpPackageBuilder(nextPath()).write(sampleManifest({ format_version: '2.12.0' }), {
      ...rows, audit_entries: [{ ...row('a'), occurred_at: '2026-11-01T00:00:00Z', operation: 'invoice_deleted', record_type: 'invoices' }],
    })).toThrow('Table "audit_entries" requires AMP 2.13.0 or later.');
  }, DOWNGRADE_TIMEOUT_MS);

  it('keeps an audit entry whose record is gone, and refuses one that names a record the package lacks', () => {
    const row = (id: string) => ({ package_record_id: id, source_record_id: id, external_identifier_namespace: 'alga:source' });
    const entry = { ...row('a'), occurred_at: '2026-11-01T00:00:00Z', operation: 'invoice_deleted', record_type: 'invoices', record_source_id: 'gone', record_entity: 'invoices', actor_source_id: 'gone too' };
    const build = (more: object) => { const path = nextPath(); new AmpPackageBuilder(path).write(sampleManifest(), { organizations: [{ ...row('o'), name: 'Acme' }], audit_entries: [{ ...entry, ...more }] }); return validateAmpPackage(path); };
    expect(build({})).toMatchObject({ valid: true, diagnostics: [] });
    expect(build({ record_entity: 'organizations', record_package_record_id: 'o' })).toMatchObject({ valid: true, diagnostics: [] });
    for (const wrong of [{ record_package_record_id: 'o' }, { record_entity: null, record_package_record_id: 'o' }, { record_entity: 'organizations', record_package_record_id: 'x' }])
      expect(build(wrong).diagnostics).toEqual([expect.objectContaining({ code: 'AMP_INVALID_REFERENCE', table: 'audit_entries', field: 'record_package_record_id' })]);
  }, DOWNGRADE_TIMEOUT_MS);

  it('writes a 2.11 package a 2.11 reader can open, and never drops a rule to do so', () => {
    const path = nextPath();
    const row = (id: string) => ({ package_record_id: id, source_record_id: id, external_identifier_namespace: 'alga:source' });
    const rows = { contract_templates: [{ ...row('t'), name: 'Gold', billing_frequency: 'monthly', state: 'published', currency_code: 'USD' }] };
    new AmpPackageBuilder(path).write(sampleManifest({ format_version: '2.11.0' }), rows);
    expect(validateAmpPackage(path)).toMatchObject({ valid: true, diagnostics: [], rowCounts: { contract_templates: 1 } });
    const reader = new AmpSqliteReader(path);
    try {
      expect(reader.tableNames().filter(table => (AMP_212_TABLES as readonly string[]).includes(table))).toEqual([]);
    } finally { reader.close(); }
    expect(() => new AmpPackageBuilder(nextPath()).write(sampleManifest({ format_version: '2.11.0' }), {
      ...rows, marketplace_pricing_policies: [{ ...row('p'), key: 'standard', name: 'Standard markup', state: 'active', metadata: '{}' }],
    })).toThrow('Table "marketplace_pricing_policies" requires AMP 2.12.0 or later.');
  }, DOWNGRADE_TIMEOUT_MS);

  it('writes a 2.10 package a 2.10 reader can open, and never drops a value to do so', () => {
    const path = nextPath();
    const row = (id: string) => ({ package_record_id: id, source_record_id: id, external_identifier_namespace: 'alga:source' });
    const contract = { ...row('cc'), contract_package_record_id: 'c', organization_package_record_id: 'o' };
    const rows = { organizations: [{ ...row('o'), name: 'Acme', timezone: 'Europe/Warsaw' }], billing_contracts: [{ ...row('c'), name: 'Managed' }], client_contracts: [contract] };
    new AmpPackageBuilder(path).write(sampleManifest({ format_version: '2.10.0' }), rows);
    expect(validateAmpPackage(path)).toMatchObject({ valid: true, diagnostics: [], rowCounts: { client_contracts: 1 } });
    const reader = new AmpSqliteReader(path);
    try {
      expect(reader.tableNames().filter(table => (AMP_211_TABLES as readonly string[]).includes(table))).toEqual([]);
      expect(reader.columnNames('client_contracts')).not.toContain('template_package_record_id');
      expect(reader.columnNames('organizations')).toContain('timezone');
    } finally { reader.close(); }
    const write = (more: object) => () => new AmpPackageBuilder(nextPath()).write(sampleManifest({ format_version: '2.10.0' }), { ...rows, ...more });
    expect(write({ client_contracts: [{ ...contract, template_package_record_id: 't' }] })).toThrow('Column "client_contracts.template_package_record_id" requires AMP 2.11.0 or later.');
    expect(write({ contract_templates: [{ ...row('t'), name: 'Gold', billing_frequency: 'monthly', state: 'published', currency_code: 'USD' }] }))
      .toThrow('Table "contract_templates" requires AMP 2.11.0 or later.');
    const installation = { ...row('install'), asset_package_record_id: 'device', software_package_record_id: 'app' };
    expect(write({ software_installations: [{ ...installation, architecture: 'arm64' }] }))
      .toThrow('Column "software_installations.architecture" requires AMP 2.19.0 or later.');
    expect(write({ software_installations: [{ ...installation, last_installed_at: '2026-11-01T12:00:00Z' }] }))
      .toThrow('Column "software_installations.last_installed_at" requires AMP 2.19.0 or later.');
  }, DOWNGRADE_TIMEOUT_MS);

  it('writes a 2.9 package a 2.9 reader can open, and never drops a value to do so', () => {
    const path = nextPath();
    const row = (id: string) => ({ package_record_id: id, source_record_id: id, external_identifier_namespace: 'alga:source' });
    const client = { ...row('o'), name: 'Acme' }, board = { ...row('b'), name: 'Support' };
    new AmpPackageBuilder(path).write(sampleManifest({ format_version: '2.9.0' }), { organizations: [client], work_boards: [board] });
    expect(validateAmpPackage(path)).toMatchObject({ valid: true, diagnostics: [], rowCounts: { organizations: 1, work_boards: 1 } });
    const reader = new AmpSqliteReader(path);
    try {
      expect(reader.tableNames().filter(table => (AMP_210_TABLES as readonly string[]).includes(table))).toEqual([]);
      expect(reader.columnNames('organizations')).not.toContain('timezone');
      expect(reader.columnNames('work_boards')).not.toContain('list_view');
    } finally { reader.close(); }
    const write = (rows: object) => () => new AmpPackageBuilder(nextPath()).write(sampleManifest({ format_version: '2.9.0' }), rows);
    expect(write({ organizations: [{ ...client, timezone: 'Europe/Warsaw' }] })).toThrow('Column "organizations.timezone" requires AMP 2.10.0 or later.');
    expect(write({ work_boards: [{ ...board, pinned: 1 }] })).toThrow('Column "work_boards.pinned" requires AMP 2.10.0 or later.');
    expect(write({ tags: [{ ...row('t'), name: 'VIP', kind: 'client' }] })).toThrow('Table "tags" requires AMP 2.10.0 or later.');
  }, DOWNGRADE_TIMEOUT_MS);

  it('writes a 2.8 package a 2.8 reader can open, and never drops a value to do so', () => {
    const path = nextPath();
    const row = (id: string) => ({ package_record_id: id, source_record_id: id, external_identifier_namespace: 'alga:source' });
    const invoice = { ...row('i'), organization_package_record_id: 'o', number: 'INV-1', currency_code: 'USD' };
    const rows = { organizations: [{ ...row('o'), name: 'Acme' }], invoices: [invoice] };
    new AmpPackageBuilder(path).write(sampleManifest({ format_version: '2.8.0' }), rows);
    expect(validateAmpPackage(path)).toMatchObject({ valid: true, diagnostics: [], rowCounts: { invoices: 1, suppliers: 0 } });
    const reader = new AmpSqliteReader(path);
    try {
      expect(reader.tableNames().filter(table => (AMP_29_TABLES as readonly string[]).includes(table))).toEqual([]);
      expect(reader.columnNames('invoices')).toContain('layout_package_record_id');
      expect(reader.columnNames('invoices')).not.toContain('custom_field_values');
    } finally { reader.close(); }
    expect(() => new AmpPackageBuilder(nextPath()).write(sampleManifest({ format_version: '2.8.0' }), { ...rows, invoices: [{ ...invoice, custom_field_values: '{}' }] }))
      .toThrow('Column "invoices.custom_field_values" requires AMP 2.9.0 or later.');
    expect(() => new AmpPackageBuilder(nextPath()).write(sampleManifest({ format_version: '2.8.0' }),
      { discounts: [{ ...row('d'), name: 'Loyalty', kind: 'percentage', value: '10.0000', starts_at: '2026-01-01T00:00:00.000Z' }] }))
      .toThrow('Table "discounts" requires AMP 2.9.0 or later.');
  }, DOWNGRADE_TIMEOUT_MS);

  it('writes a 2.7 package a 2.7 reader can open, and never drops a value to do so', () => {
    const path = nextPath();
    const service = { package_record_id: 's', source_record_id: 's', external_identifier_namespace: 'alga:source', name: 'Support' };
    new AmpPackageBuilder(path).write(sampleManifest({ format_version: '2.7.0' }), { services: [service] });
    expect(validateAmpPackage(path)).toMatchObject({ valid: true, diagnostics: [], rowCounts: { services: 1, invoices: 0 } });
    const reader = new AmpSqliteReader(path);
    try {
      expect(reader.tableNames().filter(table => (AMP_28_TABLES as readonly string[]).includes(table))).toEqual([]);
      expect(reader.columnNames('services')).not.toContain('item_kind');
      expect(reader.columnNames('quotes')).not.toContain('layout_package_record_id');
      expect(reader.readBatch('services', 10, 0)).toEqual([expect.objectContaining({ name: 'Support' })]);
    } finally { reader.close(); }
    expect(() => new AmpPackageBuilder(nextPath()).write(sampleManifest({ format_version: '2.7.0' }), { services: [{ ...service, item_kind: 'product' }] }))
      .toThrow('Column "services.item_kind" requires AMP 2.8.0 or later.');
    expect(() => new AmpPackageBuilder(nextPath()).write(sampleManifest({ format_version: '2.7.0' }), { suppliers: [{ ...service, name: 'Distributor' }] }))
      .toThrow('Table "suppliers" requires AMP 2.8.0 or later.');
  }, DOWNGRADE_TIMEOUT_MS);

  it('reads one billing schema: a 2.7 table missing a column is refused', () => {
    const result = buildWith(path => {
      const db = rawDb(path);
      db.exec('ALTER TABLE service_prices DROP COLUMN price_book_package_record_id');
      db.close();
    });
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'AMP_SCHEMA_MISMATCH', table: 'service_prices' }));
  });

  it('round-trips assets carrying asset_tag through builder, validator, and reader', () => {
    const path = nextPath();
    const rows = sampleEntityRows();
    rows.assets = [{ ...rows.assets![0], asset_tag: 'SNIPE-0042' }];
    new AmpPackageBuilder(path).write(sampleManifest(), rows);
    const result = validateAmpPackage(path);
    expect(result.valid).toBe(true);
    const reader = new AmpSqliteReader(path);
    try {
      expect(reader.allRows('assets')[0].asset_tag).toBe('SNIPE-0042');
    } finally {
      reader.close();
    }
  });

  it('rejects a table whose columns deviate from the spec', () => {
    const result = buildWith((path) => {
      const db = rawDb(path);
      db.exec('ALTER TABLE organizations ADD COLUMN alga_client_id TEXT');
      db.close();
    });
    expect(result.valid).toBe(false);
    expect(result.diagnostics.map((d) => d.code)).toContain('AMP_SCHEMA_MISMATCH');
  });

  it('rejects a giant string value', () => {
    const rows = sampleEntityRows();
    const path = nextPath();
    new AmpPackageBuilder(path).write(sampleManifest(), {
      ...rows,
      tickets: [
        {
          ...(rows.tickets![0] as object),
          status_name: 'x'.repeat(AMP_LIMITS.textBytes + 1),
        } as never,
      ],
    });
    const result = validateAmpPackage(path);
    expect(result.valid).toBe(false);
    expect(
      result.diagnostics.some((d) => d.code === 'AMP_LIMIT_EXCEEDED' && d.field === 'status_name')
    ).toBe(true);
  });

  it('carries authored content well past the plain-text limit, and refuses it past the content limit', () => {
    const rows = sampleEntityRows();
    const within = nextPath();
    new AmpPackageBuilder(within).write(sampleManifest(), {
      ...rows,
      tickets: [{ ...(rows.tickets![0] as object), description: 'x'.repeat(AMP_LIMITS.textBytes + 1) } as never],
    });
    expect(validateAmpPackage(within)).toMatchObject({ valid: true });

    const over = nextPath();
    new AmpPackageBuilder(over).write(sampleManifest(), {
      ...rows,
      tickets: [{ ...(rows.tickets![0] as object), description: 'x'.repeat(AMP_LIMITS.contentBytes + 1) } as never],
    });
    const result = validateAmpPackage(over);
    expect(result.valid).toBe(false);
    expect(
      result.diagnostics.some((d) => d.code === 'AMP_LIMIT_EXCEEDED' && d.field === 'description')
    ).toBe(true);
  }, 60_000);

  it('rejects invalid and duplicate custom field values', () => {
    const path = nextPath();
    const rows = sampleEntityRows();
    new AmpPackageBuilder(path).write(sampleManifest(), {
      ...rows,
      custom_field_values: [
        { package_record_id: 'cf-1', entity_type: 'assets', entity_package_record_id: String((rows.assets![0] as any).package_record_id), field_name: 'RAM', value_json: 'not-json' },
        { package_record_id: 'cf-2', entity_type: 'assets', entity_package_record_id: String((rows.assets![0] as any).package_record_id), field_name: 'RAM', value_json: '"16"' },
        { package_record_id: 'cf-3', entity_type: 'assets', entity_package_record_id: String((rows.assets![0] as any).package_record_id), field_name: 'Nested', value_json: `${'{"a":'.repeat(AMP_LIMITS.extensionJsonDepth + 2)}1${'}'.repeat(AMP_LIMITS.extensionJsonDepth + 2)}` },
      ],
    });
    const result = validateAmpPackage(path);
    expect(result.valid).toBe(false);
    expect(result.diagnostics.filter((diagnostic) => diagnostic.code === 'AMP_INVALID_VALUE').length).toBeGreaterThanOrEqual(3);
  });

  it('rejects deeply nested extension_json', () => {
    const rows = sampleEntityRows();
    const nested = `${'{"a":'.repeat(AMP_LIMITS.extensionJsonDepth + 2)}1${'}'.repeat(AMP_LIMITS.extensionJsonDepth + 2)}`;
    const path = nextPath();
    new AmpPackageBuilder(path).write(sampleManifest(), {
      ...rows,
      organizations: [{ ...(rows.organizations![0] as object), extension_json: nested } as never],
    });
    const result = validateAmpPackage(path);
    expect(result.valid).toBe(false);
    expect(
      result.diagnostics.some((d) => d.code === 'AMP_LIMIT_EXCEEDED' && d.field === 'extension_json')
    ).toBe(true);
  });

  it('rejects an unresolved relationship', () => {
    const rows = sampleEntityRows();
    const path = nextPath();
    new AmpPackageBuilder(path).write(sampleManifest(), {
      ...rows,
      ticket_comments: [
        {
          ...(rows.ticket_comments![0] as object),
          ticket_package_record_id: 'ticket-does-not-exist',
        } as never,
      ],
    });
    const result = validateAmpPackage(path);
    expect(result.valid).toBe(false);
    expect(result.diagnostics.map((d) => d.code)).toContain('AMP_INVALID_REFERENCE');
  });

  it('rejects a duplicated package_record_id', () => {
    const result = buildWith((path) => {
      const db = rawDb(path);
      // Bypass the PRIMARY KEY by rebuilding the table without it.
      db.exec(`
        CREATE TABLE organizations_copy AS SELECT * FROM organizations;
        INSERT INTO organizations_copy SELECT * FROM organizations;
        DROP TABLE organizations;
        ALTER TABLE organizations_copy RENAME TO organizations;
      `);
      db.close();
    });
    expect(result.valid).toBe(false);
    expect(result.diagnostics.map((d) => d.code)).toContain('AMP_DUPLICATE_RECORD_ID');
  });

  it('rejects a tampered content hash', () => {
    const result = buildWith((path) => {
      const db = rawDb(path);
      db.prepare('UPDATE organizations SET name = ?').run('Tampered Name');
      db.close();
    });
    expect(result.valid).toBe(false);
    expect(result.diagnostics.map((d) => d.code)).toContain('AMP_HASH_MISMATCH');
  });

  it('rejects a manifest with more than one row', () => {
    const result = buildWith((path) => {
      const db = rawDb(path);
      db.exec("INSERT INTO amp_manifest SELECT * FROM amp_manifest");
      db.close();
    });
    expect(result.valid).toBe(false);
    expect(result.diagnostics.map((d) => d.code)).toContain('AMP_INVALID_MANIFEST');
  });

  it('rejects an unsupported format version with a reason', () => {
    const path = nextPath();
    new AmpPackageBuilder(path).write(sampleManifest({ format_version: '3.0.0' }), sampleEntityRows());
    const result = validateAmpPackage(path);
    expect(result.valid).toBe(false);
    const diagnostic = result.diagnostics.find((d) => d.code === 'AMP_UNSUPPORTED_VERSION');
    expect(diagnostic?.message).toContain('major version 3');
  });

  it('rejects an invalid timestamp value', () => {
    const rows = sampleEntityRows();
    const path = nextPath();
    new AmpPackageBuilder(path).write(sampleManifest(), {
      ...rows,
      tickets: [{ ...(rows.tickets![0] as object), created_at: '02/10/2026 3:04 PM' } as never],
    });
    const result = validateAmpPackage(path);
    expect(result.valid).toBe(false);
    expect(
      result.diagnostics.some((d) => d.code === 'AMP_INVALID_VALUE' && d.field === 'created_at')
    ).toBe(true);
  });

  it('enforces the package byte limit', () => {
    const path = nextPath();
    buildSamplePackage(path);
    const result = validateAmpPackage(path, { ...AMP_LIMITS, packageBytes: 16 });
    expect(result.valid).toBe(false);
    expect(result.diagnostics.map((d) => d.code)).toContain('AMP_LIMIT_EXCEEDED');
  });

  it('enforces the per-entity row limit', () => {
    const path = nextPath();
    buildSamplePackage(path);
    const result = validateAmpPackage(path, { ...AMP_LIMITS, rowsPerEntity: 0 });
    expect(result.valid).toBe(false);
    expect(
      result.diagnostics.some((d) => d.code === 'AMP_LIMIT_EXCEEDED' && d.table === 'organizations')
    ).toBe(true);
  });
});

describe('AMP products and vendor_products entities', () => {
  const baseIds = {
    source_record_id: 's',
    external_identifier_namespace: 'ns',
  };

  function build(rows: Record<string, unknown[]>): ReturnType<typeof validateAmpPackage> {
    const path = nextPath();
    new AmpPackageBuilder(path).write(sampleManifest(), rows as never);
    return validateAmpPackage(path);
  }

  it('includes both tables in the entity allowlist and validates the sample', () => {
    expect(AMP_ENTITY_TABLES).toContain('products');
    expect(AMP_ENTITY_TABLES).toContain('vendor_products');
    const path = nextPath();
    buildSamplePackage(path);
    const result = validateAmpPackage(path);
    expect(result.diagnostics).toEqual([]);
    expect(result.rowCounts.products).toBe(1);
    expect(result.rowCounts.vendor_products).toBe(1);
  });

  it('rejects extra columns on products', () => {
    const builder = new AmpPackageBuilder(nextPath());
    expect(() =>
      builder.write(sampleManifest(), {
        products: [{ package_record_id: 'p', ...baseIds, name: 'x', surprise: 1 } as never],
      })
    ).toThrow(/not allowlisted/);
  });

  it('rejects a products table with a missing column', () => {
    const path = nextPath();
    buildSamplePackage(path);
    const zip = new AdmZip(path);
    const databasePath = join(workDir, `mutation-${++fileCounter}.sqlite`);
    writeFileSync(databasePath, zip.readFile('data.sqlite')!);
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
      DatabaseSync: new (p: string) => { exec(sql: string): void; close(): void };
    };
    const db = new DatabaseSync(databasePath);
    db.exec('ALTER TABLE vendor_products DROP COLUMN lead_time_days');
    db.close();
    zip.updateFile('data.sqlite', readFileSync(databasePath));
    zip.writeZip(path);
    unlinkSync(databasePath);
    const result = validateAmpPackage(path);
    expect(result.valid).toBe(false);
    expect(result.diagnostics.some((d) => d.code === 'AMP_SCHEMA_MISMATCH' && d.table === 'vendor_products')).toBe(true);
  });

  it('requires a product name and a vendor name', () => {
    const result = build({
      products: [{ package_record_id: 'p', ...baseIds, name: '' }],
      vendor_products: [{ package_record_id: 'v', ...baseIds, product_sku: 'A', vendor_name: '' }],
    });
    const fields = result.diagnostics.map((d) => `${d.table}.${d.field}`);
    expect(fields).toContain('products.name');
    expect(fields).toContain('vendor_products.vendor_name');
  });

  it('rejects negative, fractional and out-of-range numeric values', () => {
    const result = build({
      products: [
        { package_record_id: 'p', ...baseIds, name: 'x', price_minor: -1, cost_minor: 1.5, is_active: 2 },
      ],
      vendor_products: [
        { package_record_id: 'v', ...baseIds, product_sku: 'A', vendor_name: 'V', unit_cost_minor: -5, lead_time_days: 99999, is_preferred: 7 },
      ],
    });
    const fields = result.diagnostics.map((d) => `${d.table}.${d.field}`);
    for (const expected of [
      'products.price_minor',
      'products.cost_minor',
      'products.is_active',
      'vendor_products.unit_cost_minor',
      'vendor_products.lead_time_days',
      'vendor_products.is_preferred',
    ]) {
      expect(fields).toContain(expected);
    }
  });

  it('rejects malformed currency codes', () => {
    const result = build({
      products: [{ package_record_id: 'p', ...baseIds, name: 'x', price_minor: 1, price_currency: 'usd' }],
    });
    expect(result.diagnostics.some((d) => d.field === 'price_currency')).toBe(true);
  });

  it('requires a product reference or product_sku on vendor_products', () => {
    const result = build({
      vendor_products: [{ package_record_id: 'v', ...baseIds, vendor_name: 'V' }],
    });
    expect(result.diagnostics.some((d) => d.table === 'vendor_products' && d.field === 'product_package_record_id')).toBe(true);
  });

  it('accepts product_sku alone and rejects a dangling product reference', () => {
    expect(
      build({ vendor_products: [{ package_record_id: 'v', ...baseIds, product_sku: 'A', vendor_name: 'V' }] }).diagnostics
    ).toEqual([]);
    const dangling = build({
      vendor_products: [{ package_record_id: 'v', ...baseIds, product_package_record_id: 'nope', vendor_name: 'V' }],
    });
    expect(dangling.diagnostics.some((d) => d.code === 'AMP_INVALID_REFERENCE')).toBe(true);
  });
});

describe('AMP checkouts entity validation and backward compatibility', () => {
  const baseIds = { source_record_id: 'src-co-1', external_identifier_namespace: 'snipeit:demo' };
  const sampleAsset = {
    package_record_id: 'asset-1',
    source_record_id: 'hw-1',
    external_identifier_namespace: 'snipeit:demo',
    name: 'Laptop 1',
  };

  function build(rows: Parameters<AmpPackageBuilder['write']>[1], formatVersion?: string) {
    const path = nextPath();
    new AmpPackageBuilder(path).write(
      sampleManifest(formatVersion ? { format_version: formatVersion } : {}),
      rows
    );
    return validateAmpPackage(path);
  }

  it('validates open and closed checkouts with external identifiers and holder kinds', () => {
    const result = build({
      organizations: [{ package_record_id: 'org-1', source_record_id: 'c-1', external_identifier_namespace: 'snipeit:demo', name: 'Acme' }],
      locations: [{ package_record_id: 'loc-1', source_record_id: 'l-1', external_identifier_namespace: 'snipeit:demo', organization_package_record_id: 'org-1', name: 'HQ' }],
      contacts: [{ package_record_id: 'con-1', source_record_id: 'u-1', external_identifier_namespace: 'snipeit:demo', organization_package_record_id: 'org-1', first_name: 'Jane', last_name: 'Doe', email: 'jane@acme.example' }],
      assets: [
        sampleAsset,
        { package_record_id: 'asset-2', source_record_id: 'hw-2', external_identifier_namespace: 'snipeit:demo', name: 'Dock 1' },
      ],
      checkouts: [
        {
          package_record_id: 'co-contact',
          ...baseIds,
          item_kind: 'asset',
          item_package_record_id: 'asset-1',
          holder_kind: 'contact',
          holder_contact_package_record_id: 'con-1',
          holder_name: 'Jane Doe',
          quantity: 1,
          checked_out_at: '2026-01-10T09:00:00Z',
          expected_checkin_at: '2026-06-10T00:00:00Z',
          checkout_note: 'New hire laptop',
          is_open: 1,
        },
        {
          package_record_id: 'co-user',
          source_record_id: 'src-co-2',
          external_identifier_namespace: 'snipeit:demo',
          item_kind: 'asset',
          item_package_record_id: 'asset-2',
          holder_kind: 'user',
          holder_user_email: 'tech@msp.example',
          holder_name: 'MSP Tech',
          checked_out_at: '2026-01-12T10:00:00Z',
          checked_in_at: '2026-01-20T17:00:00Z',
          checkin_note: 'Returned clean',
          is_open: 0,
        },
      ],
      external_identifiers: [
        {
          package_record_id: 'ext-co-1',
          entity_type: 'checkouts',
          entity_package_record_id: 'co-contact',
          namespace: 'snipeit:demo',
          value: 'open:hw-1',
        },
      ],
    });
    expect(result.diagnostics).toEqual([]);
    expect(result.valid).toBe(true);
    expect(result.rowCounts.checkouts).toBe(2);
  });

  it('rejects invalid checkout item_kind, holder_kind, timestamps, dangling refs, and open+checked_in_at conflict', () => {
    const result = build({
      assets: [sampleAsset],
      checkouts: [
        {
          package_record_id: 'co-bad',
          ...baseIds,
          item_kind: 'widget' as never,
          item_package_record_id: 'missing-asset',
          holder_kind: 'alien' as never,
          checked_out_at: 'not-a-timestamp',
          expected_checkin_at: '2026-01-01',
          checked_in_at: '2026-01-02T00:00:00Z',
          is_open: 1,
          quantity: 0,
        },
      ],
    });
    expect(result.valid).toBe(false);
    const fields = result.diagnostics.map((d) => `${d.code}:${d.field ?? ''}`);
    expect(fields).toContain('AMP_INVALID_VALUE:item_kind');
    expect(fields).toContain('AMP_INVALID_REFERENCE:item_package_record_id');
    expect(fields).toContain('AMP_INVALID_VALUE:holder_kind');
    expect(fields).toContain('AMP_INVALID_VALUE:checked_out_at');
    expect(fields).toContain('AMP_INVALID_VALUE:expected_checkin_at');
    expect(fields).toContain('AMP_INVALID_VALUE:checked_in_at');
    expect(fields).toContain('AMP_INVALID_VALUE:quantity');
  });

  it('remains backward-compatible with AMP 2.0 packages lacking the checkouts table', () => {
    const path = nextPath();
    const rows = sampleEntityRows();
    delete rows.checkouts;
    new AmpPackageBuilder(path).write(sampleManifest({ format_version: '2.0.0' }), rows);
    const legacy = validateAmpPackage(path);
    expect(legacy.valid).toBe(true);
    expect(legacy.rowCounts).not.toHaveProperty('contracts');
    expect(legacy.rowCounts).not.toHaveProperty('time_entries');
    const zip = new AdmZip(path);
    const dbPath = join(workDir, `legacy-no-checkouts-${++fileCounter}.sqlite`);
    writeFileSync(dbPath, zip.readFile('data.sqlite')!);
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
      DatabaseSync: new (p: string) => { exec(sql: string): void; close(): void };
    };
    const sqlite = new DatabaseSync(dbPath);
    sqlite.exec('DROP TABLE checkouts');
    sqlite.close();
    zip.updateFile('data.sqlite', readFileSync(dbPath));
    zip.writeZip(path);
    unlinkSync(dbPath);

    const result = validateAmpPackage(path);
    expect(result.diagnostics).toEqual([]);
    expect(result.valid).toBe(true);
  });
});

describe('AMP services and catalog_prices entities', () => {
  const ids = { source_record_id: 's', external_identifier_namespace: 'ns' };
  function build(rows: Record<string, unknown[]>): ReturnType<typeof validateAmpPackage> {
    const path = nextPath();
    new AmpPackageBuilder(path).write(sampleManifest(), rows as never);
    return validateAmpPackage(path);
  }

  it('lists both tables and validates the sample rows', () => {
    expect(AMP_ENTITY_TABLES).toContain('services');
    expect(AMP_ENTITY_TABLES).toContain('catalog_prices');
    const path = nextPath();
    buildSamplePackage(path);
    const result = validateAmpPackage(path);
    expect(result.diagnostics).toEqual([]);
    expect(result.rowCounts.services).toBe(1);
    expect(result.rowCounts.catalog_prices).toBe(1);
  });

  it('allows identifier-free catalog prices through package validation but rejects malformed price data', () => {
    const result = build({
      catalog_prices: [
        { package_record_id: 'a', ...ids, currency: 'USD', rate_minor: 1 },
        { package_record_id: 'b', ...ids, sku: 'x', item_kind: 'bundle' },
        { package_record_id: 'c', ...ids, sku: 'x', rate_minor: -5 },
        { package_record_id: 'd', ...ids, sku: 'x', currency: 'usd' },
      ] as never,
    });
    expect(result.valid).toBe(false);
    const diagnostics = result.diagnostics.filter((d) => d.table === 'catalog_prices');
    expect(diagnostics).toHaveLength(3);
    expect(diagnostics.map((diagnostic) => diagnostic.field)).not.toContain('item_ref');
  });

  it('requires a service name and resolves catalog price references into the package', () => {
    expect(() => build({ services: [{ package_record_id: 'a', ...ids }] as never })).toThrow(/NOT NULL/);
    const dangling = build({
      catalog_prices: [{ package_record_id: 'a', ...ids, service_package_record_id: 'missing', rate_minor: 1, currency: 'USD' }] as never,
    });
    expect(dangling.valid).toBe(false);
  });
});

describe('AMP licenses, stock_locations and product_stock entities (S21)', () => {
  const ids = { source_record_id: 's', external_identifier_namespace: 'snipeit:demo' };
  const org = { package_record_id: 'org-1', ...ids, name: 'Acme' };
  const product = { package_record_id: 'prod-1', ...ids, name: 'USB Mouse' };
  const location = { package_record_id: 'stock-1', ...ids, organization_package_record_id: 'org-1', name: 'Acme HQ' };
  const license = { package_record_id: 'lic-1', ...ids, organization_package_record_id: 'org-1', name: 'Office', seats: 5, expiration_date: '2027-01-01' };
  const baseCheckout = {
    ...ids,
    holder_kind: 'user',
    holder_user_email: 'tech@msp.example',
    checked_out_at: '2026-01-01T00:00:00Z',
    is_open: 1,
  };

  function build(rows: Record<string, unknown[]>, mutate?: (dbPath: string) => void) {
    const path = nextPath();
    new AmpPackageBuilder(path).write(sampleManifest(), rows as never);
    if (mutate) {
      const zip = new AdmZip(path);
      const dbPath = join(workDir, `mutate-${++fileCounter}.sqlite`);
      writeFileSync(dbPath, zip.readFile('data.sqlite')!);
      mutate(dbPath);
      zip.updateFile('data.sqlite', readFileSync(dbPath));
      zip.writeZip(path);
      unlinkSync(dbPath);
    }
    return validateAmpPackage(path);
  }

  it('validates licenses, stock locations, product stock and kind-aware checkout items', () => {
    const result = build({
      organizations: [org],
      products: [product],
      licenses: [license],
      stock_locations: [location],
      product_stock: [{ package_record_id: 'ps-1', ...ids, product_package_record_id: 'prod-1', stock_location_package_record_id: 'stock-1', stock_role: 'accessory', quantity_on_hand: 4 }],
      checkouts: [
        { package_record_id: 'co-lic', ...baseCheckout, item_kind: 'license', item_package_record_id: 'lic-1' },
        { package_record_id: 'co-prod', ...baseCheckout, item_kind: 'product', item_package_record_id: 'prod-1', stock_location_package_record_id: 'stock-1', quantity: 2 },
      ],
    });
    expect(result.diagnostics).toEqual([]);
    expect(result.valid).toBe(true);
    expect(result.rowCounts.licenses).toBe(1);
    expect(result.rowCounts.product_stock).toBe(1);
  });

  it('rejects a checkout item that resolves in the wrong table, a product checkout without a stock location, and bad stock values', () => {
    const result = build({
      organizations: [org],
      products: [product],
      licenses: [license],
      stock_locations: [location],
      product_stock: [{ package_record_id: 'ps-1', ...ids, product_package_record_id: 'prod-1', stock_location_package_record_id: 'stock-1', stock_role: 'gadget', quantity_on_hand: -1 }],
      checkouts: [
        // a license id used as an asset item
        { package_record_id: 'co-wrong', ...baseCheckout, item_kind: 'asset', item_package_record_id: 'lic-1' },
        { package_record_id: 'co-nostock', ...baseCheckout, item_kind: 'product', item_package_record_id: 'prod-1' },
      ],
    });
    expect(result.valid).toBe(false);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'AMP_INVALID_REFERENCE', table: 'checkouts', recordId: 'co-wrong', field: 'item_package_record_id' }));
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ table: 'checkouts', recordId: 'co-nostock', field: 'stock_location_package_record_id' }));
    expect(result.diagnostics.filter((d) => d.table === 'product_stock').length).toBeGreaterThanOrEqual(1);
  });

  it('still validates a checkouts table written before the stock_location column existed', () => {
    const result = build(
      {
        organizations: [org],
        assets: [{ package_record_id: 'asset-1', ...ids, name: 'Laptop' }],
        checkouts: [{ package_record_id: 'co-1', ...baseCheckout, item_kind: 'asset', item_package_record_id: 'asset-1' }],
      },
      (dbPath) => {
        const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
          DatabaseSync: new (p: string) => { exec(sql: string): void; close(): void };
        };
        const sqlite = new DatabaseSync(dbPath);
        sqlite.exec('ALTER TABLE checkouts DROP COLUMN stock_location_package_record_id');
        sqlite.close();
      },
    );
    expect(result.diagnostics).toEqual([]);
    expect(result.valid).toBe(true);
  });
});
