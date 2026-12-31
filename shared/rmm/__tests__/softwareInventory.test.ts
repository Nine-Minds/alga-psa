import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The batched full-replace sync every RMM ingest (Datto, Xcitium, Action1) and
 * the manual write path share. Two things are pinned here: the per-item
 * semantics the RMM ingests already relied on (a missing version never erases a
 * known one), and the opt-in explicit-null semantics the manual path needs
 * (omitted keeps, null clears).
 */

type Row = Record<string, any>;

const h = vi.hoisted(() => {
  const tables: Record<string, Row[]> = { software_catalog: [], asset_software: [] };
  const counts = { selects: 0, inserts: 0, updates: 0 };
  let sequence = 0;

  const matches = (where: Row) => (row: Row) => Object.entries(where).every(([column, value]) => (
    value === null ? row[column] === null || row[column] === undefined : row[column] === value
  ));

  const project = (columns: string[] | undefined) => (row: Row) => (
    columns && columns.length > 0 ? Object.fromEntries(columns.map((c) => [c, row[c] ?? null])) : { ...row }
  );

  class QB {
    private filters: Array<(row: Row) => boolean> = [];
    private order: string | null = null;

    constructor(private readonly table: string, tenant: string) {
      this.filters.push((row) => row.tenant === tenant);
    }

    where(arg: any) {
      if (typeof arg === 'function') {
        const ors: Array<(row: Row) => boolean> = [];
        const sub: any = {
          orWhere: (clause: Row) => { ors.push(matches(clause)); return sub; },
          where: (clause: Row) => { ors.push(matches(clause)); return sub; },
        };
        arg(sub);
        this.filters.push((row) => ors.some((predicate) => predicate(row)));
      } else {
        this.filters.push(matches(arg));
      }
      return this;
    }

    whereIn(column: string, values: unknown[]) {
      this.filters.push((row) => values.includes(row[column]));
      return this;
    }

    orderBy(column: string) {
      this.order = column;
      return this;
    }

    private rows(): Row[] {
      const found = (tables[this.table] ?? []).filter((row) => this.filters.every((predicate) => predicate(row)));
      return this.order ? [...found].sort((a, b) => String(a[this.order!]).localeCompare(String(b[this.order!]))) : found;
    }

    async select(columns?: string[]) {
      counts.selects += 1;
      return this.rows().map(project(columns));
    }

    async first(columns?: string[] | string, ...rest: string[]) {
      counts.selects += 1;
      const list = Array.isArray(columns) ? columns : columns ? [columns, ...rest] : undefined;
      const [row] = this.rows();
      return row ? project(list)(row) : undefined;
    }

    insert(data: Row | Row[]) {
      const table = this.table;
      const rows = (Array.isArray(data) ? data : [data]).map((row) => ({
        software_id: row.software_id ?? `sw-${String(++sequence).padStart(3, '0')}`,
        ...row,
      }));
      let applied: Row[] | null = null;
      const run = () => {
        if (!applied) {
          counts.inserts += 1;
          (tables[table] ??= []).push(...rows.map((row) => ({ ...row })));
          applied = rows;
        }
        return applied;
      };
      return {
        returning: (columns: string[]) => Promise.resolve(run().map(project(columns))),
        then: (resolve: (value: number) => unknown, reject?: (reason: unknown) => unknown) =>
          Promise.resolve(run().length).then(resolve, reject),
      };
    }

    async update(patch: Row) {
      counts.updates += 1;
      const rows = this.rows();
      for (const row of rows) Object.assign(row, patch);
      return rows.length;
    }
  }

  return { tables, counts, QB, reset: () => { sequence = 0; } };
});

vi.mock('@alga-psa/db', () => ({
  tenantDb: (_conn: unknown, tenant: string) => ({ table: (name: string) => new h.QB(name, tenant) }),
}));

const { syncAssetSoftwareList, normalizeSoftwareName } = await import('../softwareInventory');

const TENANT = 'tenant-1';
const ASSET = 'asset-1';
const SYNC_AT = new Date('2026-12-01T10:00:00.000Z');
const knex = {} as any;

function catalogRow(name: string, publisher: string | null = null, softwareId?: string): string {
  const id = softwareId ?? `cat-${name.toLowerCase().replace(/\W+/g, '')}`;
  h.tables.software_catalog.push({
    tenant: TENANT,
    software_id: id,
    name,
    normalized_name: normalizeSoftwareName(name),
    publisher,
    category: 'application',
    software_type: 'application',
    is_managed: false,
    is_security_relevant: false,
  });
  return id;
}

function installRow(softwareId: string, overrides: Row = {}): void {
  h.tables.asset_software.push({
    tenant: TENANT,
    asset_id: ASSET,
    software_id: softwareId,
    version: null,
    install_path: null,
    install_date: null,
    size_bytes: null,
    first_seen_at: new Date('2026-01-01T00:00:00.000Z'),
    last_seen_at: new Date('2026-01-01T00:00:00.000Z'),
    is_current: true,
    uninstalled_at: null,
    ...overrides,
  });
}

const installs = () => h.tables.asset_software.filter((row) => row.asset_id === ASSET);
const install = (softwareId: string) => installs().find((row) => row.software_id === softwareId);

beforeEach(() => {
  h.tables.software_catalog = [];
  h.tables.asset_software = [];
  h.counts.selects = 0;
  h.counts.inserts = 0;
  h.counts.updates = 0;
  h.reset();
});

describe('syncAssetSoftwareList (default RMM path)', () => {
  it('creates the catalog row and the install for a title the tenant has never seen', async () => {
    const stats = await syncAssetSoftwareList(knex, TENANT, ASSET, [
      { name: 'Google Chrome', version: '125.0', publisher: 'Google LLC', installPath: 'C:/chrome' },
    ], SYNC_AT);

    const catalog = h.tables.software_catalog[0];
    expect(catalog).toMatchObject({ name: 'Google Chrome', normalized_name: 'google chrome', publisher: 'Google LLC' });
    expect(installs()).toEqual([expect.objectContaining({
      software_id: catalog.software_id,
      version: '125.0',
      install_path: 'C:/chrome',
      first_seen_at: SYNC_AT,
      last_seen_at: SYNC_AT,
      is_current: true,
    })]);
    expect(stats).toEqual({ installed: 1, uninstalled: 0, catalogCreated: 1, total_current: 1 });
  });

  it('reuses an existing catalog row and counts no catalog creation', async () => {
    const chrome = catalogRow('Google Chrome', 'Google LLC');

    const stats = await syncAssetSoftwareList(knex, TENANT, ASSET, [
      { name: 'Google Chrome', version: '125.0', publisher: 'Google LLC' },
    ], SYNC_AT);

    expect(h.tables.software_catalog).toHaveLength(1);
    expect(install(chrome)).toMatchObject({ version: '125.0' });
    expect(stats).toMatchObject({ installed: 1, catalogCreated: 0 });
  });

  it('keeps the stored version when the provider reports null or an empty string (Datto "unknown")', async () => {
    const chrome = catalogRow('Google Chrome');
    const firefox = catalogRow('Firefox');
    installRow(chrome, { version: '124.0' });
    installRow(firefox, { version: '130.0' });

    await syncAssetSoftwareList(knex, TENANT, ASSET, [
      { name: 'Google Chrome', version: null },
      { name: 'Firefox', version: '' },
    ], SYNC_AT);

    expect(install(chrome)).toMatchObject({ version: '124.0', last_seen_at: SYNC_AT });
    expect(install(firefox)).toMatchObject({ version: '130.0' });
  });

  it('reinstalls a previously uninstalled title, keeping first_seen_at', async () => {
    const chrome = catalogRow('Google Chrome');
    installRow(chrome, { is_current: false, uninstalled_at: new Date('2026-06-01T00:00:00.000Z'), version: '120.0' });

    const stats = await syncAssetSoftwareList(knex, TENANT, ASSET, [{ name: 'Google Chrome', version: '125.0' }], SYNC_AT);

    expect(install(chrome)).toMatchObject({
      is_current: true,
      uninstalled_at: null,
      version: '125.0',
      first_seen_at: new Date('2026-01-01T00:00:00.000Z'),
    });
    expect(stats).toMatchObject({ installed: 1, uninstalled: 0, total_current: 1 });
  });

  it('marks titles missing from the list uninstalled without deleting their history', async () => {
    const chrome = catalogRow('Google Chrome');
    const slack = catalogRow('Slack');
    installRow(chrome);
    installRow(slack, { version: '4.1' });

    const stats = await syncAssetSoftwareList(knex, TENANT, ASSET, [{ name: 'Google Chrome' }], SYNC_AT);

    expect(install(slack)).toMatchObject({ is_current: false, uninstalled_at: SYNC_AT, version: '4.1' });
    expect(installs()).toHaveLength(2);
    expect(stats).toMatchObject({ uninstalled: 1, total_current: 1 });
  });

  it('writes install_date and size_bytes when a provider reports them', async () => {
    const stats = await syncAssetSoftwareList(knex, TENANT, ASSET, [
      { name: 'Slack', install_date: '2026-10-15', size_bytes: 4938 },
    ], SYNC_AT);

    expect(installs()[0]).toMatchObject({ install_date: '2026-10-15', size_bytes: 4938 });
    expect(stats.installed).toBe(1);
  });

  it('leaves install_date and size_bytes untouched for an item that omits them', async () => {
    const slack = catalogRow('Slack');
    installRow(slack, { install_date: '2026-10-15', size_bytes: 4938 });

    await syncAssetSoftwareList(knex, TENANT, ASSET, [{ name: 'Slack', version: '4.2' }], SYNC_AT);

    expect(install(slack)).toMatchObject({ install_date: '2026-10-15', size_bytes: 4938, version: '4.2' });
  });

  it('resolves duplicate items with the same catalog identity to one row, last item winning', async () => {
    const stats = await syncAssetSoftwareList(knex, TENANT, ASSET, [
      { name: 'Google Chrome', version: '124.0' },
      { name: 'google  chrome', version: '125.0' },
    ], SYNC_AT);

    expect(h.tables.software_catalog).toHaveLength(1);
    expect(installs()).toHaveLength(1);
    expect(installs()[0]).toMatchObject({ version: '125.0' });
    expect(stats).toMatchObject({ installed: 1, total_current: 1 });
  });

  it('treats the same title with different publishers as different software', async () => {
    await syncAssetSoftwareList(knex, TENANT, ASSET, [
      { name: 'Agent', publisher: 'Vendor A' },
      { name: 'Agent', publisher: 'Vendor B' },
      { name: 'Agent' },
    ], SYNC_AT);

    expect(h.tables.software_catalog.map((row) => row.publisher)).toEqual(
      expect.arrayContaining([null, 'Vendor A', 'Vendor B']),
    );
    expect(h.tables.software_catalog).toHaveLength(3);
    expect(installs()).toHaveLength(3);
  });

  it('skips nameless items instead of creating empty catalog rows', async () => {
    const stats = await syncAssetSoftwareList(knex, TENANT, ASSET, [
      { name: '' },
      { name: 'Slack' },
    ] as any, SYNC_AT);

    expect(h.tables.software_catalog).toHaveLength(1);
    expect(stats).toMatchObject({ installed: 1, total_current: 1 });
  });

  it('batches an unchanged re-sync into one grouped UPDATE instead of one per title', async () => {
    const ids = ['A', 'B', 'C', 'D', 'E'].map((name) => catalogRow(`App ${name}`));
    for (const id of ids) installRow(id, { version: '1.0' });
    h.counts.updates = 0;
    h.counts.selects = 0;

    const stats = await syncAssetSoftwareList(
      knex,
      TENANT,
      ASSET,
      ids.map((_, index) => ({ name: `App ${['A', 'B', 'C', 'D', 'E'][index]}`, version: '1.0' })),
      SYNC_AT,
    );

    expect(h.counts.updates).toBe(1);
    // One read of the asset's rows plus one chunked catalog lookup.
    expect(h.counts.selects).toBe(2);
    expect(stats).toMatchObject({ installed: 0, uninstalled: 0, catalogCreated: 0, total_current: 5 });
    expect(installs().every((row) => row.last_seen_at === SYNC_AT)).toBe(true);
  });

  it('marks every title uninstalled for an empty list', async () => {
    const chrome = catalogRow('Google Chrome');
    installRow(chrome);

    const stats = await syncAssetSoftwareList(knex, TENANT, ASSET, [], SYNC_AT);

    expect(install(chrome)).toMatchObject({ is_current: false, uninstalled_at: SYNC_AT });
    expect(stats).toEqual({ installed: 0, uninstalled: 1, catalogCreated: 0, total_current: 0 });
  });

  it('never touches another asset\'s installs', async () => {
    const chrome = catalogRow('Google Chrome');
    h.tables.asset_software.push({
      tenant: TENANT, asset_id: 'other-asset', software_id: chrome, version: '1.0', is_current: true,
      install_path: null, install_date: null, size_bytes: null, uninstalled_at: null,
      first_seen_at: SYNC_AT, last_seen_at: SYNC_AT,
    });

    await syncAssetSoftwareList(knex, TENANT, ASSET, [], SYNC_AT);

    expect(h.tables.asset_software.find((row) => row.asset_id === 'other-asset')).toMatchObject({ is_current: true });
  });
});

describe('syncAssetSoftwareList with explicitNulls (manual write path)', () => {
  it('clears a field for an explicit null and keeps it for an omitted key', async () => {
    const chrome = catalogRow('Google Chrome');
    const slack = catalogRow('Slack');
    installRow(chrome, { version: '124.0', install_date: '2026-10-15' });
    installRow(slack, { version: '4.1', install_date: '2026-09-01' });

    await syncAssetSoftwareList(knex, TENANT, ASSET, [
      { name: 'Google Chrome', version: null, install_date: null },
      { name: 'Slack' },
    ], SYNC_AT, { explicitNulls: true });

    expect(install(chrome)).toMatchObject({ version: null, install_date: null });
    expect(install(slack)).toMatchObject({ version: '4.1', install_date: '2026-09-01' });
  });

  it('treats an empty string as a cleared field', async () => {
    const chrome = catalogRow('Google Chrome');
    installRow(chrome, { version: '124.0' });

    await syncAssetSoftwareList(knex, TENANT, ASSET, [
      { name: 'Google Chrome', version: '' },
    ], SYNC_AT, { explicitNulls: true });

    expect(install(chrome)).toMatchObject({ version: null });
  });

  it('keeps the install history of a title dropped from a manual replacement', async () => {
    const chrome = catalogRow('Google Chrome');
    installRow(chrome, { version: '124.0', first_seen_at: new Date('2026-01-01T00:00:00.000Z') });

    const stats = await syncAssetSoftwareList(knex, TENANT, ASSET, [], SYNC_AT, { explicitNulls: true });

    expect(install(chrome)).toMatchObject({
      is_current: false,
      uninstalled_at: SYNC_AT,
      version: '124.0',
      first_seen_at: new Date('2026-01-01T00:00:00.000Z'),
    });
    expect(stats).toMatchObject({ uninstalled: 1, total_current: 0 });
  });

  it('counts catalog creations separately from installs on a mixed replacement', async () => {
    const chrome = catalogRow('Google Chrome');
    installRow(chrome, { version: '124.0' });

    const stats = await syncAssetSoftwareList(knex, TENANT, ASSET, [
      { name: 'Google Chrome', version: '125.0' },
      { name: 'Brand New App', version: '1.0' },
    ], SYNC_AT, { explicitNulls: true });

    // One asset_software insert, one catalog row created, the existing title updated.
    expect(stats).toEqual({ installed: 1, uninstalled: 0, catalogCreated: 1, total_current: 2 });
  });
});
