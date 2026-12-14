import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AMP_WORKSPACE_TABLES } from '@alga-psa/migration-spec';
import { AmpSqliteReader, validateAmpPackage } from '@alga-psa/migration-sdk';
import {
  SNIPEIT_PULL_FEEDS,
  SnipeItPullError,
  listConnectors,
  normalizeSnipeItApiBaseUrl,
  pullAndProduceSnipeItAmp,
  produceSnipeItAmpFromDataset,
  pullSnipeItFeeds,
  snipeItConnector,
  type SnipeItFeedDataset,
} from '../src/index';
import { parseSnipeItPurchaseCost } from '../src/snipeit/values';

const workDir = mkdtempSync(join(tmpdir(), 'amp-snipeit-test-'));
const SECRET_TOKEN = 'snipeit-super-secret-token-never-persist-998877';

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function sampleDataset(): SnipeItFeedDataset {
  return {
    companies: [
      { id: 10, name: 'Acme &amp; Co.', phone: '+1-555-0101', website: 'https://acme.example' },
      { id: 11, name: 'Beta Corp', phone: '+1-555-0202' },
    ],
    locations: [
      {
        id: 20,
        name: 'Acme HQ',
        address: '100 Main St',
        address2: 'Suite 400',
        city: 'Austin',
        state: 'TX',
        zip: '78701',
        country: 'United States',
        company: { id: 10, name: 'Acme &amp; Co.' },
      },
      {
        // Incomplete address: should emit a warning diagnostic and not block valid hardware
        id: 21,
        name: 'Closet B',
        address: null,
        city: null,
        country: null,
        company: { id: 10, name: 'Acme &amp; Co.' },
      },
    ],
    users: [
      {
        id: 30,
        first_name: 'Jane',
        last_name: 'Doe',
        name: 'Jane Doe',
        username: 'jdoe',
        email: 'jane.doe@acme.example',
        phone: '+1-555-0199',
        jobtitle: 'Operations Director',
        company: { id: 10, name: 'Acme &amp; Co.' },
        location: { id: 20, name: 'Acme HQ' },
        permissions: { superuser: '0' },
      },
      {
        id: 31,
        first_name: 'Alex',
        last_name: 'Admin',
        name: 'Alex Admin',
        username: 'aadmin',
        email: 'alex@msp.example',
        permissions: { superuser: '1' },
      },
    ],
    categories: [
      { id: 40, name: 'Laptop', category_type: 'asset' },
      { id: 41, name: 'Dock', category_type: 'asset' },
      { id: 42, name: 'Display', category_type: 'asset' },
    ],
    manufacturers: [
      { id: 50, name: 'Dell' },
      { id: 51, name: 'LG' },
    ],
    models: [
      { id: 60, name: 'Latitude 7440', category: { id: 40, name: 'Laptop' }, manufacturer: { id: 50, name: 'Dell' } },
      { id: 61, name: 'WD22TB4 Dock', category: { id: 41, name: 'Dock' }, manufacturer: { id: 50, name: 'Dell' } },
      { id: 62, name: 'UltraFine 32', category: { id: 42, name: 'Display' }, manufacturer: { id: 51, name: 'LG' } },
    ],
    statuslabels: [
      { id: 70, name: 'Ready to Deploy', type: 'deployable' },
      { id: 71, name: 'In Repair', type: 'pending' },
      { id: 72, name: 'Retired', type: 'archived' },
    ],
    suppliers: [
      { id: 80, name: 'CDW Corporation' },
    ],
    hardware: [
      {
        id: 100,
        name: 'ACME-LAPTOP-01',
        asset_tag: 'TAG-SNIPE-100',
        serial: 'SN-LAP-100',
        model: { id: 60, name: 'Latitude 7440' },
        category: { id: 40, name: 'Laptop' },
        manufacturer: { id: 50, name: 'Dell' },
        status_label: { id: 70, name: 'Ready to Deploy', status_meta: 'deployed' },
        supplier: { id: 80, name: 'CDW Corporation' },
        company: { id: 10, name: 'Acme &amp; Co.' },
        location: { id: 20, name: 'Acme HQ' },
        purchase_date: { date: '2025-02-10', formatted: '2025-02-10' },
        purchase_cost: '$1,499.50',
        order_number: 'PO-2025-100',
        warranty_months: 36,
        notes: 'Issued with USB-C charger &amp; sleeve',
        assigned_to: { id: 30, name: 'Jane Doe', type: 'user', email: 'jane.doe@acme.example' },
        last_checkout: { datetime: '2025-03-01 14:30:00', formatted: '2025-03-01 14:30' },
        expected_checkin: { date: '2027-03-01', formatted: '2027-03-01' },
        custom_fields: {
          'MAC Address': { field: '_snipeit_mac_1', value: 'AA:BB:CC:11:22:33' },
          'Cost Center': { field: '_snipeit_cc_2', value: 'ENG-42' },
        },
      },
      {
        id: 101,
        name: 'ACME-DOCK-01',
        asset_tag: 'TAG-SNIPE-101',
        serial: 'SN-DOCK-101',
        model: { id: 61, name: 'WD22TB4 Dock' },
        category: { id: 41, name: 'Dock' },
        manufacturer: { id: 50, name: 'Dell' },
        status_label: { id: 70, name: 'Ready to Deploy', status_meta: 'deployed' },
        company: { id: 10, name: 'Acme &amp; Co.' },
        assigned_to: { id: 100, name: 'ACME-LAPTOP-01', type: 'asset' },
        last_checkout: { datetime: '2025-03-02 09:00:00' },
      },
      {
        id: 102,
        name: 'BOARDROOM-TV',
        asset_tag: 'TAG-SNIPE-102',
        serial: 'SN-DISP-102',
        model: { id: 62, name: 'UltraFine 32' },
        category: { id: 42, name: 'Display' },
        manufacturer: { id: 51, name: 'LG' },
        status_label: { id: 71, name: 'In Repair', status_meta: 'pending' },
        company: { id: 10, name: 'Acme &amp; Co.' },
        assigned_to: { id: 20, name: 'Acme HQ', type: 'location' },
        last_checkout: { datetime: '2025-04-01 08:00:00' },
      },
      {
        id: 103,
        name: 'MSP-LOANER-01',
        asset_tag: 'TAG-SNIPE-103',
        serial: 'SN-LOAN-103',
        model: { id: 60, name: 'Latitude 7440' },
        category: { id: 40, name: 'Laptop' },
        manufacturer: { id: 50, name: 'Dell' },
        status_label: { id: 70, name: 'Ready to Deploy', status_meta: 'deployed' },
        company: { id: 10, name: 'Acme &amp; Co.' },
        assigned_to: { id: 31, name: 'Alex Admin', type: 'user', email: 'alex@msp.example', username: 'aadmin' },
        last_checkout: { datetime: '2025-05-01 11:15:00' },
        expected_checkin: { date: '2026-12-31' },
      },
    ],
    activity: [
      // Earlier closed stay for asset 100 (F099)
      {
        id: 900,
        action_type: 'checkout',
        action_date: { datetime: '2025-02-12 09:00:00' },
        note: 'Initial imaging checkout',
        item: { id: 100, name: 'ACME-LAPTOP-01', type: 'asset' },
        target: { id: 31, name: 'Alex Admin', type: 'user', email: 'alex@msp.example' },
      },
      {
        id: 901,
        action_type: 'checkin from',
        action_date: { datetime: '2025-02-14 17:00:00' },
        note: 'Imaging finished',
        item: { id: 100, name: 'ACME-LAPTOP-01', type: 'asset' },
        target: { id: 31, name: 'Alex Admin', type: 'user', email: 'alex@msp.example' },
      },
      // Active checkout activity matching open checkout for asset 100
      {
        id: 902,
        action_type: 'checkout',
        action_date: { datetime: '2025-03-01 14:30:00' },
        note: 'Handed to Jane at onboarding',
        item: { id: 100, name: 'ACME-LAPTOP-01', type: 'asset' },
        target: { id: 30, name: 'Jane Doe', type: 'user', email: 'jane.doe@acme.example' },
      },
    ],
  };
}

function createMockSnipeItFetch(dataset: SnipeItFeedDataset, calls: Array<{ url: string; method: string; auth: string | null; redirect?: RequestRedirect }>): typeof fetch {
  const mapPathToRows = (pathname: string): unknown[] => {
    // Part 2: top-level lists and per-parent child lists, as recorded from Snipe-IT.
    const child = /\/api\/v1\/(licenses|accessories|consumables|components)\/([^/]+)\/(seats|checkedout|users|assets)$/.exec(pathname);
    if (child) {
      const [, parent, id] = child;
      const rowsByParent: Record<string, { rows: Array<Record<string, unknown>>; key: string }> = {
        licenses: { rows: (dataset.license_seats ?? []) as never, key: 'license_id' },
        accessories: { rows: (dataset.accessory_checkouts ?? []) as never, key: 'accessory_id' },
        consumables: { rows: (dataset.consumable_checkouts ?? []) as never, key: 'consumable_id' },
        components: { rows: (dataset.component_assets ?? []) as never, key: 'component_id' },
      };
      // The recorded rows carry the parent key; a real API does not, so strip it to prove the puller stamps it.
      return rowsByParent[parent].rows
        .filter((row) => String(row[rowsByParent[parent].key]) === id)
        .map((row) => {
          const { [rowsByParent[parent].key]: _omitted, ...rest } = row;
          return rest;
        });
    }
    if (pathname.endsWith('/api/v1/licenses')) return dataset.licenses ?? [];
    if (pathname.endsWith('/api/v1/accessories')) return dataset.accessories ?? [];
    if (pathname.endsWith('/api/v1/consumables')) return dataset.consumables ?? [];
    if (pathname.endsWith('/api/v1/components')) return dataset.components ?? [];
    if (pathname.endsWith('/api/v1/companies')) return dataset.companies;
    if (pathname.endsWith('/api/v1/locations')) return dataset.locations;
    if (pathname.endsWith('/api/v1/users')) return dataset.users;
    if (pathname.endsWith('/api/v1/categories')) return dataset.categories;
    if (pathname.endsWith('/api/v1/manufacturers')) return dataset.manufacturers;
    if (pathname.endsWith('/api/v1/models')) return dataset.models;
    if (pathname.endsWith('/api/v1/statuslabels')) return dataset.statuslabels;
    if (pathname.endsWith('/api/v1/suppliers')) return dataset.suppliers;
    if (pathname.endsWith('/api/v1/hardware')) return dataset.hardware;
    if (pathname.endsWith('/api/v1/reports/activity')) return dataset.activity;
    return [];
  };

  return (async (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl);
    const headers = new Headers(init?.headers);
    calls.push({
      url: rawUrl,
      method: init?.method ?? 'GET',
      auth: headers.get('authorization'),
      redirect: init?.redirect,
    });
    const allRows = mapPathToRows(url.pathname);
    const limit = Number(url.searchParams.get('limit') ?? '500');
    const offset = Number(url.searchParams.get('offset') ?? '0');
    const slice = allRows.slice(offset, offset + limit);
    return new Response(JSON.stringify({ total: allRows.length, rows: slice }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
}

describe('Snipe-IT read-only HTTP puller', () => {
  it('normalizes base URLs with or without /api/v1 and rejects invalid or credential-bearing URLs', () => {
    expect(normalizeSnipeItApiBaseUrl('https://snipe.example.com/').toString()).toBe('https://snipe.example.com/api/v1/');
    expect(normalizeSnipeItApiBaseUrl('https://snipe.example.com/api/v1').toString()).toBe('https://snipe.example.com/api/v1/');
    expect(() => normalizeSnipeItApiBaseUrl('ftp://snipe.example.com')).toThrow(SnipeItPullError);
    expect(() => normalizeSnipeItApiBaseUrl('https://user:pass@snipe.example.com')).toThrow(SnipeItPullError);
  });

  it('pulls all part-1 endpoints with pagination, Bearer auth, GET-only, and zero token leakage', async () => {
    const dataset = sampleDataset();
    const calls: Array<{ url: string; method: string; auth: string | null; redirect?: RequestRedirect }> = [];
    const logs: string[] = [];
    const outDir = join(workDir, 'pulled-feeds');

    const result = await pullSnipeItFeeds({
      baseUrl: 'https://snipeit.example.test',
      apiToken: SECRET_TOKEN,
      outDir,
      pageSize: 2, // Forces multi-page pagination on hardware (4 rows) and activity (3 rows)
      fetchImpl: createMockSnipeItFetch(dataset, calls),
      log: (line) => logs.push(line),
    });

    expect(result.feeds.map((f) => f.feed)).toEqual([...SNIPEIT_PULL_FEEDS]);
    expect(result.data.hardware).toHaveLength(4);
    expect(result.data.activity).toHaveLength(3);
    expect(result.feeds.find((f) => f.feed === 'hardware')?.pages).toBe(2);
    expect(result.feeds.find((f) => f.feed === 'activity')?.pages).toBe(2);

    // Every single request is a read-only GET with Bearer auth and redirect: error
    expect(calls.length).toBeGreaterThanOrEqual(12);
    for (const call of calls) {
      expect(call.method).toBe('GET');
      expect(call.auth).toBe(`Bearer ${SECRET_TOKEN}`);
      expect(call.redirect).toBe('error');
    }

    // Activity endpoint passes item_type=asset
    expect(calls.some((c) => c.url.includes('/api/v1/reports/activity?item_type=asset'))).toBe(true);

    // Proof that SECRET_TOKEN never appears in written files, logs, or summaries
    for (const file of readdirSync(outDir)) {
      const content = readFileSync(join(outDir, file), 'utf8');
      expect(content).not.toContain(SECRET_TOKEN);
    }
    expect(logs.join('\n')).not.toContain(SECRET_TOKEN);
    expect(JSON.stringify(result.feeds)).not.toContain(SECRET_TOKEN);
  });

  it('handles 401/403 auth failures, redirects, and 429 rate-limit retries cleanly without leaking tokens', async () => {
    const authFailFetch = (async () => new Response(SECRET_TOKEN, { status: 401 })) as typeof fetch;
    await expect(
      pullSnipeItFeeds({ baseUrl: 'https://snipeit.example.test', apiToken: SECRET_TOKEN, fetchImpl: authFailFetch })
    ).rejects.toSatisfy((error: unknown) => {
      return error instanceof SnipeItPullError && error.code === 'auth_failed' && !error.message.includes(SECRET_TOKEN);
    });

    const redirectFetch = (async () => new Response('', { status: 302, headers: { location: 'https://evil.test' } })) as typeof fetch;
    await expect(
      pullSnipeItFeeds({ baseUrl: 'https://snipeit.example.test', apiToken: SECRET_TOKEN, fetchImpl: redirectFetch })
    ).rejects.toMatchObject({ code: 'redirect_refused' });

    let attempts = 0;
    const retryFetch = (async () => {
      attempts += 1;
      if (attempts === 1) return new Response('slow down', { status: 429 });
      return new Response(JSON.stringify({ total: 0, rows: [] }), { status: 200 });
    }) as typeof fetch;
    const ok = await pullSnipeItFeeds({
      baseUrl: 'https://snipeit.example.test',
      apiToken: SECRET_TOKEN,
      fetchImpl: retryFetch,
      retryDelayMs: 1,
    });
    expect(ok.feeds).toHaveLength(SNIPEIT_PULL_FEEDS.length);
    // One retried 429, then the 14 top-level feeds; child feeds have no parents to follow.
    expect(attempts).toBe(15);
  });
});

describe('Snipe-IT AMP connector', () => {
  it('is registered in listConnectors() with source_system snipe-it', () => {
    const connector = listConnectors().find((c) => c.descriptor.name === 'snipeit');
    expect(connector).toBe(snipeItConnector);
    expect(connector?.descriptor.sourceSystem).toBe('snipe-it');
  });

  it('converts pulled Snipe-IT fixtures into a valid AMP package with checkouts, custom fields, and zero workspace tables', async () => {
    const dataset = sampleDataset();
    const calls: Array<{ url: string; method: string; auth: string | null; redirect?: RequestRedirect }> = [];
    const outputPath = join(workDir, 'snipeit-fixture.amp');

    const { produced } = await pullAndProduceSnipeItAmp(
      {
        baseUrl: 'https://snipeit.example.test',
        apiToken: SECRET_TOKEN,
        fetchImpl: createMockSnipeItFetch(dataset, calls),
      },
      {
        outputPath,
        namespace: 'demo-instance',
        defaultCurrency: 'EUR',
      },
    );

    expect(produced.manifest.source_system).toBe('snipe-it');
    expect(produced.manifest.producer_name).toBe('snipeit');

    const validation = validateAmpPackage(outputPath);
    expect(validation.diagnostics).toEqual([]);
    expect(validation.valid).toBe(true);

    // Must never emit workspace tables (people, documents, etc.)
    for (const wsTable of AMP_WORKSPACE_TABLES) {
      expect(validation.rowCounts[wsTable] ?? 0).toBe(0);
    }

    const reader = new AmpSqliteReader(outputPath);
    try {
      const orgs = reader.allRows('organizations');
      expect(orgs).toHaveLength(2);
      expect(orgs[0].name).toBe('Acme & Co.'); // HTML entity decoded

      // Only complete location emitted; incomplete Closet B warned in diagnostics
      const locs = reader.allRows('locations');
      expect(locs).toHaveLength(1);
      expect(locs[0]).toMatchObject({ name: 'Acme HQ', country_code: 'US', city: 'Austin' });
      expect(produced.diagnostics.some((d) => d.code === 'SNIPEIT_LOCATION_INCOMPLETE_ADDRESS')).toBe(true);

      // Client user -> contact; MSP superuser excluded from contacts
      const contacts = reader.allRows('contacts');
      expect(contacts).toHaveLength(1);
      expect(contacts[0]).toMatchObject({
        first_name: 'Jane',
        last_name: 'Doe',
        email: 'jane.doe@acme.example',
        title: 'Operations Director',
      });

      const assets = reader.allRows('assets');
      expect(assets).toHaveLength(4);
      const laptop = assets.find((a) => a.source_record_id === '100')!;
      expect(laptop).toMatchObject({
        name: 'ACME-LAPTOP-01',
        asset_tag: 'TAG-SNIPE-100',
        serial_number: 'SN-LAP-100',
        asset_type_name: 'Laptop',
        manufacturer: 'Dell',
        model: 'Latitude 7440',
        status: 'Ready to Deploy',
        purchase_date: '2025-02-10',
        warranty_ends_on: '2028-02-10',
        assignee_package_record_id: null,
      });
      const laptopExt = JSON.parse(String(laptop.extension_json));
      expect(laptopExt).toMatchObject({
        status_kind: 'deployable',
        vendor_name: 'CDW Corporation',
        order_number: 'PO-2025-100',
        notes: 'Issued with USB-C charger & sleeve',
        purchase_cost: 149950,
        __assumed_currency: 'EUR',
      });

      const customFields = reader.allRows('custom_field_values');
      expect(customFields).toContainEqual(
        expect.objectContaining({
          entity_type: 'assets',
          entity_package_record_id: laptop.package_record_id,
          field_name: 'MAC Address',
          value_json: '"AA:BB:CC:11:22:33"',
        })
      );

      // 4 open checkouts (contact, asset, location, MSP user) + 1 closed history stay from activity log
      const checkouts = reader.allRows('checkouts');
      expect(checkouts).toHaveLength(5);

      const openLaptop = checkouts.find((c) => c.source_record_id === 'open:asset:100')!;
      expect(openLaptop).toMatchObject({
        item_kind: 'asset',
        item_package_record_id: 'snipeit-asset-100',
        holder_kind: 'contact',
        holder_contact_package_record_id: 'snipeit-contact-30',
        checked_out_at: '2025-03-01T14:30:00Z',
        expected_checkin_at: '2027-03-01T00:00:00Z',
        checked_in_at: null,
        checkout_note: 'Handed to Jane at onboarding',
        is_open: 1,
      });

      const openDock = checkouts.find((c) => c.source_record_id === 'open:asset:101')!;
      expect(openDock).toMatchObject({
        holder_kind: 'asset',
        holder_asset_package_record_id: 'snipeit-asset-100',
        is_open: 1,
      });

      const openDisplay = checkouts.find((c) => c.source_record_id === 'open:asset:102')!;
      expect(openDisplay).toMatchObject({
        holder_kind: 'location',
        holder_location_package_record_id: 'snipeit-loc-20',
        is_open: 1,
      });

      const openLoaner = checkouts.find((c) => c.source_record_id === 'open:asset:103')!;
      expect(openLoaner).toMatchObject({
        holder_kind: 'user',
        holder_user_email: 'alex@msp.example',
        expected_checkin_at: '2026-12-31T00:00:00Z',
        is_open: 1,
      });

      const closedHistory = checkouts.find((c) => c.source_record_id === 'history:900')!;
      expect(closedHistory).toMatchObject({
        item_package_record_id: 'snipeit-asset-100',
        checked_out_at: '2025-02-12T09:00:00Z',
        checked_in_at: '2025-02-14T17:00:00Z',
        checkout_note: 'Initial imaging checkout',
        checkin_note: 'Imaging finished',
        is_open: 0,
      });

      const extIds = reader.allRows('external_identifiers');
      expect(extIds.some((e) => e.entity_type === 'assets' && e.value === '100')).toBe(true);
      expect(extIds.some((e) => e.entity_type === 'checkouts' && e.value === 'open:asset:100')).toBe(true);
    } finally {
      reader.close();
    }
  });

  it('does not misclassify skipped non-MSP users or inline client users as MSP staff holders', async () => {
    const dataset: SnipeItFeedDataset = {
      companies: [{ id: 10, name: 'Acme Corp' }],
      locations: [],
      users: [
        // Non-MSP user skipped for blank email (still carries a username)
        {
          id: 40,
          first_name: 'NoEmail',
          last_name: 'User',
          name: 'NoEmail User',
          username: 'noemail',
          email: null,
          company: { id: 10, name: 'Acme Corp' },
          permissions: { superuser: '0' },
        },
        // Non-MSP user skipped for blank name (still carries an email)
        {
          id: 41,
          first_name: null,
          last_name: null,
          name: null,
          username: null,
          email: 'nameless@acme.example',
          company: { id: 10, name: 'Acme Corp' },
          permissions: { superuser: '0' },
        },
        // Legitimate MSP staff user
        {
          id: 42,
          first_name: 'Tech',
          last_name: 'Staff',
          name: 'Tech Staff',
          username: 'tstaff',
          email: 'tech@msp.example',
          permissions: { admin: '1' },
        },
      ],
      categories: [{ id: 1, name: 'Laptop' }],
      manufacturers: [{ id: 1, name: 'Dell' }],
      models: [{ id: 1, name: 'XPS', category: { id: 1, name: 'Laptop' }, manufacturer: { id: 1, name: 'Dell' } }],
      statuslabels: [{ id: 1, name: 'Deployed', type: 'deployable' }],
      suppliers: [],
      hardware: [
        {
          id: 200,
          name: 'LAPTOP-NO-EMAIL',
          asset_tag: 'TAG-200',
          model: { id: 1, name: 'XPS' },
          status_label: { id: 1, name: 'Deployed', status_type: 'deployable' },
          company: { id: 10, name: 'Acme Corp' },
          assigned_to: { id: 40, name: 'NoEmail User', username: 'noemail', type: 'user' },
          last_checkout: { datetime: '2025-06-01 10:00:00' },
        },
        {
          id: 201,
          name: 'LAPTOP-NO-NAME',
          asset_tag: 'TAG-201',
          model: { id: 1, name: 'XPS' },
          status_label: { id: 1, name: 'Deployed', status_type: 'deployable' },
          company: { id: 10, name: 'Acme Corp' },
          assigned_to: { id: 41, email: 'nameless@acme.example', type: 'user' },
          last_checkout: { datetime: '2025-06-02 10:00:00' },
        },
        {
          id: 202,
          name: 'LAPTOP-INLINE-CLIENT',
          asset_tag: 'TAG-202',
          model: { id: 1, name: 'XPS' },
          status_label: { id: 1, name: 'Deployed', status_type: 'deployable' },
          company: { id: 10, name: 'Acme Corp' },
          // Inline user not present in users feed and not flagged as MSP staff
          assigned_to: { id: 99, name: 'Ghost Client', email: 'ghost@acme.example', username: 'ghost', type: 'user' },
          last_checkout: { datetime: '2025-06-03 10:00:00' },
        },
        {
          id: 203,
          name: 'LAPTOP-MSP-STAFF',
          asset_tag: 'TAG-203',
          model: { id: 1, name: 'XPS' },
          status_label: { id: 1, name: 'Deployed', status_type: 'deployable' },
          company: { id: 10, name: 'Acme Corp' },
          assigned_to: { id: 42, name: 'Tech Staff', email: 'tech@msp.example', type: 'user' },
          last_checkout: { datetime: '2025-06-04 10:00:00' },
        },
        {
          id: 204,
          name: 'LAPTOP-COMPANY-LOAN',
          asset_tag: 'TAG-204',
          model: { id: 1, name: 'XPS' },
          status_label: { id: 1, name: 'Deployed', status_type: 'deployable' },
          company: { id: 10, name: 'Acme Corp' },
          assigned_to: { id: 10, name: 'Acme Corp', type: 'company' },
          last_checkout: { datetime: '2025-06-05 10:00:00' },
        },
      ],
      activity: [],
    };

    const outputPath = join(workDir, 'snipeit-skipped-users.amp');
    const calls: Array<{ url: string; method: string; auth: string | null; redirect?: RequestRedirect }> = [];
    const { produced } = await pullAndProduceSnipeItAmp(
      {
        baseUrl: 'https://snipeit.example.test',
        apiToken: SECRET_TOKEN,
        fetchImpl: createMockSnipeItFetch(dataset, calls),
      },
      { outputPath, namespace: 'skipped-users', defaultCurrency: 'EUR' },
    );

    const unresolvedDiags = produced.diagnostics.filter(
      (d) => d.code === 'SNIPEIT_OPEN_CHECKOUT_HOLDER_UNRESOLVED',
    );
    expect(unresolvedDiags).toHaveLength(3);

    const reader = new AmpSqliteReader(outputPath);
    try {
      const checkouts = reader.allRows('checkouts');
      expect(checkouts).toHaveLength(2);
      expect(checkouts.find((c) => c.source_record_id === 'open:asset:203')).toMatchObject({
        holder_kind: 'user',
        holder_user_email: 'tech@msp.example',
        is_open: 1,
      });
      expect(checkouts.find((c) => c.source_record_id === 'open:asset:204')).toMatchObject({
        holder_kind: 'client',
        holder_organization_package_record_id: 'snipeit-org-10',
        is_open: 1,
      });
      expect(checkouts.some((c) => c.source_record_id === 'open:asset:200')).toBe(false);
      expect(checkouts.some((c) => c.source_record_id === 'open:asset:201')).toBe(false);
      expect(checkouts.some((c) => c.source_record_id === 'open:asset:202')).toBe(false);
    } finally {
      reader.close();
    }
  });

  it('drops invalid or unscaled purchase_cost values with reason diagnostics while keeping valid ones', async () => {
    expect(parseSnipeItPurchaseCost('10.999', 'USD', undefined)).toEqual({
      ok: false,
      reason: 'precision',
    });
    expect(parseSnipeItPurchaseCost('-5.00', 'USD', undefined)).toEqual({
      ok: false,
      reason: 'negative',
    });
    expect(parseSnipeItPurchaseCost('$1,299.50', null, 'USD')).toEqual({
      ok: true,
      value: { minor: 129950, currency: null, assumedCurrency: 'USD' },
    });

    const dataset: SnipeItFeedDataset = {
      companies: [{ id: 10, name: 'Acme Corp' }],
      locations: [],
      users: [],
      categories: [{ id: 1, name: 'Laptop' }],
      manufacturers: [{ id: 1, name: 'Dell' }],
      models: [{ id: 1, name: 'XPS', category: { id: 1, name: 'Laptop' }, manufacturer: { id: 1, name: 'Dell' } }],
      statuslabels: [{ id: 1, name: 'Deployed', type: 'deployable' }],
      suppliers: [],
      hardware: [
        {
          id: 300,
          name: 'LAPTOP-BAD-PRECISION',
          asset_tag: 'TAG-300',
          model: { id: 1, name: 'XPS' },
          status_label: { id: 1, name: 'Deployed', status_type: 'deployable' },
          company: { id: 10, name: 'Acme Corp' },
          purchase_cost: '19.999',
        },
        {
          id: 301,
          name: 'LAPTOP-UNSUPPORTED-CCY',
          asset_tag: 'TAG-301',
          model: { id: 1, name: 'XPS' },
          status_label: { id: 1, name: 'Deployed', status_type: 'deployable' },
          company: { id: 10, name: 'Acme Corp' },
          purchase_cost: '100.00',
          purchase_cost_currency: 'XYZ',
        },
        {
          id: 302,
          name: 'LAPTOP-VALID-COST',
          asset_tag: 'TAG-302',
          model: { id: 1, name: 'XPS' },
          status_label: { id: 1, name: 'Deployed', status_type: 'deployable' },
          company: { id: 10, name: 'Acme Corp' },
          purchase_cost: '$1,299.50',
        },
      ],
      activity: [],
    };

    const outputPath = join(workDir, 'snipeit-cost-diagnostics.amp');
    const calls: Array<{ url: string; method: string; auth: string | null; redirect?: RequestRedirect }> = [];
    const { produced } = await pullAndProduceSnipeItAmp(
      {
        baseUrl: 'https://snipeit.example.test',
        apiToken: SECRET_TOKEN,
        fetchImpl: createMockSnipeItFetch(dataset, calls),
      },
      { outputPath, namespace: 'cost-diag', defaultCurrency: 'USD' },
    );

    const costDiags = produced.diagnostics.filter((d) => d.code === 'SNIPEIT_PURCHASE_COST_DROPPED');
    expect(costDiags).toHaveLength(2);
    expect(costDiags[0].message).toContain('(precision)');
    expect(costDiags[1].message).toContain('unsupported currency "XYZ"');

    const reader = new AmpSqliteReader(outputPath);
    try {
      const assets = reader.allRows('assets');
      const badAsset = assets.find((a) => a.source_record_id === '300')!;
      const goodAsset = assets.find((a) => a.source_record_id === '302')!;
      expect(JSON.parse(String(badAsset.extension_json)).purchase_cost).toBeUndefined();
      expect(JSON.parse(String(goodAsset.extension_json))).toMatchObject({
        purchase_cost: 129950,
        __assumed_currency: 'USD',
      });
    } finally {
      reader.close();
    }
  });

  it('pairs multi-stay history, closes consecutive checkouts without dropping stays, never duplicates open checkouts, and emits deterministic external_identifiers across repeated pulls', async () => {
    const dataset: SnipeItFeedDataset = {
      companies: [{ id: 10, name: 'Acme Corp' }],
      locations: [
        {
          id: 20,
          name: 'Acme HQ',
          address: '100 Main St',
          city: 'Austin',
          state: 'TX',
          zip: '78701',
          country: 'US',
          company: { id: 10, name: 'Acme Corp' },
        },
      ],
      users: [
        {
          id: 30,
          first_name: 'Jane',
          last_name: 'Doe',
          name: 'Jane Doe',
          email: 'jane@acme.example',
          company: { id: 10, name: 'Acme Corp' },
          permissions: { superuser: '0' },
        },
        // MSP staff referenced ONLY in historical activity (no open checkout)
        {
          id: 32,
          first_name: 'Sam',
          last_name: 'FormerAdmin',
          name: 'Sam FormerAdmin',
          username: 'sformer',
          email: 'sam@msp.example',
          permissions: { admin: '1' },
        },
      ],
      categories: [{ id: 40, name: 'Laptop' }],
      manufacturers: [{ id: 50, name: 'Dell' }],
      models: [{ id: 60, name: 'Latitude', category: { id: 40, name: 'Laptop' }, manufacturer: { id: 50, name: 'Dell' } }],
      statuslabels: [{ id: 70, name: 'Deployed', type: 'deployable' }],
      suppliers: [],
      hardware: [
        {
          id: 100,
          name: 'ACME-LAPTOP-100',
          asset_tag: 'TAG-H-100',
          serial: 'SN-H-100',
          model: { id: 60, name: 'Latitude' },
          status_label: { id: 70, name: 'Deployed', status_type: 'deployable' },
          company: { id: 10, name: 'Acme Corp' },
          assigned_to: { id: 30, name: 'Jane Doe', type: 'user', email: 'jane@acme.example' },
          last_checkout: { datetime: '2025-04-01 12:00:00' },
        },
      ],
      activity: [
        // Stay 1: checkout -> checkin at identical timestamp with numeric IDs 99 < 100
        {
          id: 100,
          action_type: 'checkin from',
          action_date: { datetime: '2025-01-10 09:00:00' },
          note: 'Quick check-in',
          item: { id: 100, name: 'ACME-LAPTOP-100', type: 'asset' },
          target: { id: 32, name: 'Sam FormerAdmin', type: 'user', email: 'sam@msp.example' },
        },
        {
          id: 99,
          action_type: 'checkout',
          action_date: { datetime: '2025-01-10 09:00:00' },
          note: 'Bench imaging by historical-only MSP user',
          item: { id: 100, name: 'ACME-LAPTOP-100', type: 'asset' },
          target: { id: 32, name: 'Sam FormerAdmin', type: 'user', email: 'sam@msp.example' },
        },
        // Duplicate activity row (paginated overlap) must be deduplicated
        {
          id: 99,
          action_type: 'checkout',
          action_date: { datetime: '2025-01-10 09:00:00' },
          note: 'Bench imaging by historical-only MSP user',
          item: { id: 100, name: 'ACME-LAPTOP-100', type: 'asset' },
          target: { id: 32, name: 'Sam FormerAdmin', type: 'user', email: 'sam@msp.example' },
        },
        // Stay 2: consecutive checkout to location WITHOUT intervening checkin -> closes at Stay 3 timestamp
        {
          id: 101,
          action_type: 'checkout',
          action_date: { datetime: '2025-02-01 08:00:00' },
          note: 'Staged in HQ conference room',
          item: { id: 100, name: 'ACME-LAPTOP-100', type: 'asset' },
          target: { id: 20, name: 'Acme HQ', type: 'location' },
        },
        // Stay 3: consecutive checkout directly to company WITHOUT intervening checkin -> closes at open checkout timestamp
        {
          id: 102,
          action_type: 'checkout',
          action_date: { datetime: '2025-03-01 10:00:00' },
          note: 'Loaned to Acme company pool',
          item: { id: 100, name: 'ACME-LAPTOP-100', type: 'asset' },
          target: { id: 10, name: 'Acme Corp', type: 'company' },
        },
        // Open checkout activity row -> must NOT be duplicated as a closed history stay
        {
          id: 103,
          action_type: 'checkout',
          action_date: { datetime: '2025-04-01 12:00:00' },
          note: 'Currently held by Jane',
          item: { id: 100, name: 'ACME-LAPTOP-100', type: 'asset' },
          target: { id: 30, name: 'Jane Doe', type: 'user', email: 'jane@acme.example' },
        },
      ],
    };

    const outputPath1 = join(workDir, 'snipeit-history-pull-1.amp');
    const outputPath2 = join(workDir, 'snipeit-history-pull-2.amp');
    const calls1: Array<{ url: string; method: string; auth: string | null; redirect?: RequestRedirect }> = [];
    const calls2: Array<{ url: string; method: string; auth: string | null; redirect?: RequestRedirect }> = [];

    await pullAndProduceSnipeItAmp(
      { baseUrl: 'https://snipeit.example.test', apiToken: SECRET_TOKEN, fetchImpl: createMockSnipeItFetch(dataset, calls1) },
      { outputPath: outputPath1, namespace: 'determinism-check', defaultCurrency: 'EUR' },
    );
    await pullAndProduceSnipeItAmp(
      { baseUrl: 'https://snipeit.example.test', apiToken: SECRET_TOKEN, fetchImpl: createMockSnipeItFetch(dataset, calls2) },
      { outputPath: outputPath2, namespace: 'determinism-check', defaultCurrency: 'EUR' },
    );

    const reader1 = new AmpSqliteReader(outputPath1);
    const reader2 = new AmpSqliteReader(outputPath2);
    try {
      const checkouts1 = reader1.allRows('checkouts');
      // 1 open + 3 closed historical stays (99, 101, 102); activity 103 NOT duplicated as closed
      expect(checkouts1).toHaveLength(4);
      expect(checkouts1.some((c) => c.source_record_id === 'history:103')).toBe(false);

      expect(checkouts1.find((c) => c.source_record_id === 'open:asset:100')).toMatchObject({
        is_open: 1,
        holder_kind: 'contact',
        holder_contact_package_record_id: 'snipeit-contact-30',
        checkout_note: 'Currently held by Jane',
      });
      expect(checkouts1.find((c) => c.source_record_id === 'history:99')).toMatchObject({
        is_open: 0,
        holder_kind: 'user',
        holder_user_email: 'sam@msp.example',
        holder_external_identifier: 'sformer',
        holder_name: 'Sam FormerAdmin',
        checked_out_at: '2025-01-10T09:00:00Z',
        checked_in_at: '2025-01-10T09:00:00Z',
        checkout_note: 'Bench imaging by historical-only MSP user',
        checkin_note: 'Quick check-in',
      });
      expect(checkouts1.find((c) => c.source_record_id === 'history:101')).toMatchObject({
        is_open: 0,
        holder_kind: 'location',
        holder_location_package_record_id: 'snipeit-loc-20',
        checked_out_at: '2025-02-01T08:00:00Z',
        checked_in_at: '2025-03-01T10:00:00Z',
        checkout_note: 'Staged in HQ conference room',
        checkin_note: null,
      });
      expect(checkouts1.find((c) => c.source_record_id === 'history:102')).toMatchObject({
        is_open: 0,
        holder_kind: 'client',
        holder_organization_package_record_id: 'snipeit-org-10',
        checked_out_at: '2025-03-01T10:00:00Z',
        checked_in_at: '2025-04-01T12:00:00Z',
        checkout_note: 'Loaned to Acme company pool',
        checkin_note: null,
      });

      // Every entity emitted carries an external_identifier and identical identity keys across two pulls
      const extractIds = (reader: AmpSqliteReader, table: 'organizations' | 'locations' | 'contacts' | 'assets' | 'checkouts') =>
        reader.allRows(table).map((r) => ({
          package_record_id: r.package_record_id,
          source_record_id: r.source_record_id,
          external_identifier_namespace: r.external_identifier_namespace,
        }));

      for (const table of ['organizations', 'locations', 'contacts', 'assets', 'checkouts'] as const) {
        expect(extractIds(reader2, table)).toEqual(extractIds(reader1, table));
      }

      const ext1 = reader1.allRows('external_identifiers').map((e) => `${e.entity_type}:${e.entity_package_record_id}:${e.namespace}:${e.value}`).sort();
      const ext2 = reader2.allRows('external_identifiers').map((e) => `${e.entity_type}:${e.entity_package_record_id}:${e.namespace}:${e.value}`).sort();
      expect(ext2).toEqual(ext1);
      expect(ext1).toEqual([
        'assets:snipeit-asset-100:snipeit:determinism-check:100',
        'checkouts:snipeit-checkout-history-101:snipeit:determinism-check:history:101',
        'checkouts:snipeit-checkout-history-102:snipeit:determinism-check:history:102',
        'checkouts:snipeit-checkout-history-99:snipeit:determinism-check:history:99',
        'checkouts:snipeit-checkout-open-100:snipeit:determinism-check:open:asset:100',
        'contacts:snipeit-contact-30:snipeit:determinism-check:30',
        'locations:snipeit-loc-20:snipeit:determinism-check:20',
        'organizations:snipeit-org-10:snipeit:determinism-check:10',
      ]);
    } finally {
      reader1.close();
      reader2.close();
    }
  });
});

const PRODUCT_KEY_SECRET = 'AAAAA-BBBBB-CCCCC-DDDDD-EEEEE';

/** Part-2 recorded fixture: licenses with seats, accessories, consumables and components. */
function part2Dataset(): SnipeItFeedDataset {
  const base = sampleDataset();
  return {
    ...base,
    licenses: [
      {
        id: 300,
        name: 'Office Suite &amp; Teams',
        product_key: PRODUCT_KEY_SECRET,
        company: { id: 10, name: 'Acme &amp; Co.' },
        manufacturer: { id: 1, name: 'Microsoft' },
        supplier: { id: 80, name: 'CDW Corporation' },
        seats: 4,
        license_name: 'Acme IT',
        license_email: 'it@acme.example',
        purchase_date: { date: '2025-01-15' },
        purchase_cost: '300.00',
        order_number: 'PO-LIC-1',
        expiration_date: { date: '2026-01-14' },
        reassignable: true,
        notes: 'Annual &amp; renewable',
      },
      { id: 301, name: 'Orphan Tool', seats: 1 },
    ],
    license_seats: [
      { id: 3001, license_id: 300, assigned_user: { id: 30, name: 'Jane Doe', email: 'jane.doe@acme.example' }, last_checkout: { datetime: '2025-02-01 08:00:00' } },
      { id: 3002, license_id: 300, assigned_asset: { id: 100, name: 'ACME-LAPTOP-01', type: 'asset' }, last_checkout: { datetime: '2025-02-02 08:00:00' } },
      { id: 3003, license_id: 300, assigned_user: { id: 31, name: 'Alex Admin', email: 'alex@msp.example', username: 'aadmin' }, last_checkout: { datetime: '2025-02-03 08:00:00' } },
      { id: 3004, license_id: 300 },
      { id: 3005, license_id: 301, assigned_user: { id: 999, name: 'Gone User' } },
    ],
    accessories: [
      {
        id: 400,
        name: 'USB-C Charger',
        company: { id: 10, name: 'Acme &amp; Co.' },
        category: { id: 40, name: 'Power' },
        location: { id: 20, name: 'Acme HQ' },
        model_number: 'CHG-90',
        qty: 10,
        remaining_qty: 8,
        purchase_cost: '45.00',
      },
    ],
    accessory_checkouts: [
      { id: 4001, accessory_id: 400, assigned_to: { id: 30, name: 'Jane Doe', type: 'user' }, last_checkout: { datetime: '2025-03-05 10:00:00' }, note: 'Spare charger' },
      { id: 4002, accessory_id: 400, assigned_to: { id: 20, name: 'Acme HQ', type: 'location' }, created_at: { datetime: '2025-03-06 10:00:00' } },
    ],
    consumables: [
      { id: 500, name: 'Toner Black', location: { id: 77, name: 'Supply Cage' }, item_no: 'TN-BLK', qty: 20, remaining: 17, purchase_cost: '60.00' },
    ],
    consumable_checkouts: [
      // Real consumable rows describe the user, not a nested holder.
      { id: 5001, consumable_id: 500, username: 'jdoe', name: 'Jane Doe', created_at: { datetime: '2025-04-01 09:00:00' } },
      { id: 5002, consumable_id: 500, assigned_to: { id: 30, name: 'Jane Doe', type: 'user' }, created_at: { datetime: '2025-04-02 09:00:00' }, qty: 2 },
    ],
    components: [
      { id: 600, name: '16GB SODIMM', company: { id: 10, name: 'Acme &amp; Co.' }, qty: 5, remaining: 4, purchase_cost: '30.00' },
    ],
    component_assets: [
      { id: 6001, component_id: 600, asset: { id: 100, name: 'ACME-LAPTOP-01' }, qty: 1, created_at: { datetime: '2025-05-01 09:00:00' }, note: 'Upgrade' },
    ],
  };
}

describe('Snipe-IT connector part 2: licenses, accessories, consumables and components', () => {
  it('pulls parent-scoped child feeds with pagination, stamps parent ids, and never keeps product keys', async () => {
    const dataset = part2Dataset();
    const calls: Array<{ url: string; method: string; auth: string | null; redirect?: RequestRedirect }> = [];
    const outDir = join(workDir, 'pulled-part2');
    const logs: string[] = [];

    const result = await pullSnipeItFeeds({
      baseUrl: 'https://snipeit.example.test',
      apiToken: SECRET_TOKEN,
      outDir,
      pageSize: 2,
      fetchImpl: createMockSnipeItFetch(dataset, calls),
      log: (line) => logs.push(line),
    });

    expect(result.feeds.map((f) => f.feed)).toEqual([...SNIPEIT_PULL_FEEDS]);
    expect(SNIPEIT_PULL_FEEDS).toEqual(expect.arrayContaining(['licenses', 'license_seats', 'accessories', 'accessory_checkouts', 'consumables', 'consumable_checkouts', 'components', 'component_assets']));

    // License 300 has 4 seats at page size 2 -> 2 pages; the 5th seat belongs to license 301.
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual(expect.arrayContaining([
      '/api/v1/licenses/300/seats',
      '/api/v1/licenses/301/seats',
      '/api/v1/accessories/400/checkedout',
      '/api/v1/consumables/500/users',
      '/api/v1/components/600/assets',
    ]));
    expect(calls.filter((c) => c.url.includes('/licenses/300/seats'))).toHaveLength(2);
    expect(result.data.license_seats).toHaveLength(5);
    expect(result.data.license_seats!.filter((seat) => String(seat.license_id) === '300')).toHaveLength(4);
    expect(result.data.accessory_checkouts!.every((row) => String(row.accessory_id) === '400')).toBe(true);
    expect(result.data.component_assets![0]).toMatchObject({ component_id: 600 });

    for (const call of calls) {
      expect(call.method).toBe('GET');
      expect(call.auth).toBe(`Bearer ${SECRET_TOKEN}`);
    }

    // The product key is dropped at pull time: not in memory results, not on disk, not in logs.
    expect(result.data.licenses![0]).not.toHaveProperty('product_key');
    expect(result.data.licenses![0]).toMatchObject({ product_key_withheld: true });
    for (const file of readdirSync(outDir)) {
      const content = readFileSync(join(outDir, file), 'utf8');
      expect(content).not.toContain(PRODUCT_KEY_SECRET);
      expect(content).not.toContain(SECRET_TOKEN);
    }
    expect(logs.join('\n')).not.toContain(PRODUCT_KEY_SECRET);
  });

  it('maps licenses, seat holders, stock locations, product stock and stock checkouts into a valid package with dates preserved', async () => {
    const dataset = part2Dataset();
    const outputPath = join(workDir, 'snipeit-part2.amp');
    const { produced } = await pullAndProduceSnipeItAmp(
      {
        baseUrl: 'https://snipeit.example.test',
        apiToken: SECRET_TOKEN,
        fetchImpl: createMockSnipeItFetch(dataset, []),
      },
      { outputPath, namespace: 'part2', defaultCurrency: 'EUR' },
    );

    const validation = validateAmpPackage(outputPath);
    expect(validation.diagnostics).toEqual([]);
    expect(validation.valid).toBe(true);
    expect(produced.rowCounts).toMatchObject({ licenses: 2, stock_locations: 3, product_stock: 3, products: 3 });

    const reader = new AmpSqliteReader(outputPath);
    try {
      const licenses = reader.allRows('licenses');
      const office = licenses.find((l) => l.source_record_id === '300')!;
      expect(office).toMatchObject({
        name: 'Office Suite & Teams',
        organization_package_record_id: 'snipeit-org-10',
        manufacturer: 'Microsoft',
        vendor_name: 'CDW Corporation',
        seats: 4,
        licensed_to_email: 'it@acme.example',
        purchase_date: '2025-01-15',
        expiration_date: '2026-01-14',
        purchase_cost_minor: 30000,
        order_number: 'PO-LIC-1',
        notes: 'Annual & renewable',
        reassignable: 1,
      });
      // Snipe-IT lists every seat (free ones too); the orphan license has no company.
      expect(licenses.find((l) => l.source_record_id === '301')).toMatchObject({ organization_package_record_id: null, seats: 1 });

      // The product key is withheld everywhere and recorded as a secret exclusion.
      const packageText = readFileSync(outputPath).toString('latin1');
      expect(packageText).not.toContain(PRODUCT_KEY_SECRET);
      expect(JSON.stringify(reader.allRows('licenses'))).not.toContain(PRODUCT_KEY_SECRET);
      expect(reader.allRows('exclusions')).toEqual([
        expect.objectContaining({ entity_type: 'licenses', entity_package_record_id: 'snipeit-license-300', reason: 'secret' }),
      ]);

      // One stock location per Snipe-IT location: Acme HQ is client-owned and linked to its AMP location;
      // the company-less "Supply Cage" becomes an MSP-owned stock location.
      const stockLocations = reader.allRows('stock_locations');
      expect(stockLocations).toHaveLength(3);
      // The component names no location, so it lands in a stock location owned by its company.
      expect(stockLocations.find((l) => l.source_record_id === 'none:10')).toMatchObject({ organization_package_record_id: 'snipeit-org-10', location_package_record_id: null });
      expect(stockLocations.find((l) => l.name === 'Acme HQ')).toMatchObject({
        source_record_id: 'location:20',
        organization_package_record_id: 'snipeit-org-10',
        location_package_record_id: 'snipeit-loc-20',
      });
      expect(stockLocations.find((l) => l.name === 'Supply Cage')).toMatchObject({
        source_record_id: 'location:77',
        organization_package_record_id: null,
        location_package_record_id: null,
      });

      // Products keep the SKU, and opening stock = Snipe-IT remaining + what the checkouts draw out.
      const products = reader.allRows('products');
      expect(products.map((p) => p.source_record_id).sort()).toEqual(['accessory:400', 'component:600', 'consumable:500']);
      expect(products.find((p) => p.source_record_id === 'accessory:400')).toMatchObject({ sku: 'CHG-90', cost_minor: 4500 });
      const stock = reader.allRows('product_stock');
      expect(stock.find((r) => r.stock_role === 'accessory')).toMatchObject({ quantity_on_hand: 10 }); // 8 remaining + 2 out
      expect(stock.find((r) => r.stock_role === 'consumable')).toMatchObject({ quantity_on_hand: 20 }); // 17 + 1 + 2 issued
      expect(stock.find((r) => r.stock_role === 'component')).toMatchObject({ quantity_on_hand: 5 }); // 4 + 1 installed

      const checkouts = reader.allRows('checkouts');
      const seat = (seatId: string) => checkouts.find((c) => c.source_record_id === `seat:300:${seatId}`)!;
      expect(seat('3001')).toMatchObject({ item_kind: 'license', item_package_record_id: 'snipeit-license-300', holder_kind: 'contact', holder_contact_package_record_id: 'snipeit-contact-30', checked_out_at: '2025-02-01T08:00:00Z', is_open: 1 });
      expect(seat('3002')).toMatchObject({ holder_kind: 'asset', holder_asset_package_record_id: 'snipeit-asset-100' });
      expect(seat('3003')).toMatchObject({ holder_kind: 'user', holder_user_email: 'alex@msp.example' });
      expect(checkouts.find((c) => String(c.source_record_id).startsWith('seat:300:3004'))).toBeUndefined(); // free seat
      expect(checkouts.find((c) => String(c.source_record_id).startsWith('seat:301'))).toBeUndefined();
      expect(produced.diagnostics.some((d) => d.code === 'SNIPEIT_SEAT_HOLDER_UNRESOLVED')).toBe(true);

      const accessoryOut = checkouts.find((c) => c.source_record_id === 'accessory:400:4001')!;
      expect(accessoryOut).toMatchObject({
        item_kind: 'product',
        item_package_record_id: 'snipeit-accessory-400',
        stock_location_package_record_id: 'snipeit-stockloc-location-20',
        holder_kind: 'contact',
        holder_contact_package_record_id: 'snipeit-contact-30',
        quantity: 1,
        checked_out_at: '2025-03-05T10:00:00Z',
        checkout_note: 'Spare charger',
        is_open: 1,
        checked_in_at: null,
      });
      expect(checkouts.find((c) => c.source_record_id === 'accessory:400:4002')).toMatchObject({ holder_kind: 'location', holder_location_package_record_id: 'snipeit-loc-20' });

      // Consumables are issued: closed at checkout time, holder resolved from username.
      const issuedByName = checkouts.find((c) => c.source_record_id === 'consumable:500:5001')!;
      expect(issuedByName).toMatchObject({ holder_kind: 'contact', holder_contact_package_record_id: 'snipeit-contact-30', is_open: 0, checked_in_at: '2025-04-01T09:00:00Z', checked_out_at: '2025-04-01T09:00:00Z' });
      expect(checkouts.find((c) => c.source_record_id === 'consumable:500:5002')).toMatchObject({ quantity: 2, is_open: 0 });

      // Components are installed into assets.
      expect(checkouts.find((c) => c.source_record_id === 'component:600:6001')).toMatchObject({
        item_kind: 'product',
        holder_kind: 'asset',
        holder_asset_package_record_id: 'snipeit-asset-100',
        checked_out_at: '2025-05-01T09:00:00Z',
        checkout_note: 'Upgrade',
      });

      // External identifiers exist for each new entity.
      const ext = reader.allRows('external_identifiers');
      for (const entity of ['licenses', 'stock_locations', 'products', 'product_stock'] as const) {
        expect(ext.some((row) => row.entity_type === entity && row.namespace === 'snipeit:part2')).toBe(true);
      }
    } finally {
      reader.close();
    }
  });

  it('keeps a location with no company an MSP warehouse even when the instance has exactly one company', async () => {
    const acme = { id: 10, name: 'Acme Corp' };
    const dataset: SnipeItFeedDataset = {
      companies: [{ id: 10, name: 'Acme Corp' }],
      locations: [{ id: 77, name: 'Supply Cage', address: '1 Dock Rd', city: 'Austin', state: 'TX', zip: '78701', country: 'United States' }],
      users: [],
      categories: [],
      manufacturers: [],
      models: [],
      statuslabels: [],
      suppliers: [],
      hardware: [],
      activity: [],
      accessories: [
        { id: 400, name: 'USB-C Charger', location: { id: 77, name: 'Supply Cage' }, model_number: 'CHG-90', qty: 10, remaining_qty: 10 },
      ],
      consumables: [{ id: 500, name: 'Toner Black', location: { id: 77, name: 'Supply Cage' }, qty: 4, remaining: 4 }],
    };
    // Sanity: the company exists, but nothing ties the location to it.
    expect(dataset.companies).toHaveLength(1);
    expect(acme.id).toBe(10);
    const outputPath = join(workDir, 'snipeit-single-company-warehouse.amp');
    const { diagnostics } = await produceSnipeItAmpFromDataset(dataset, { outputPath, namespace: 'warehouse', defaultCurrency: 'EUR' });
    expect(diagnostics.some((d) => d.code === 'SNIPEIT_STOCK_LOCATION_NO_CLIENT')).toBe(true);

    const reader = new AmpSqliteReader(outputPath);
    try {
      const stockLocations = reader.allRows('stock_locations');
      expect(stockLocations).toHaveLength(1);
      expect(stockLocations[0]).toMatchObject({
        source_record_id: 'location:77',
        organization_package_record_id: null,
        location_package_record_id: null,
      });
    } finally {
      reader.close();
    }
  });

  it('is deterministic across repeated pulls and still produces packages from dumps without part-2 feeds', async () => {
    const dataset = part2Dataset();
    const identifiers = async (name: string) => {
      const outputPath = join(workDir, name);
      await pullAndProduceSnipeItAmp(
        { baseUrl: 'https://snipeit.example.test', apiToken: SECRET_TOKEN, fetchImpl: createMockSnipeItFetch(dataset, []) },
        { outputPath, namespace: 'part2', defaultCurrency: 'EUR' },
      );
      const reader = new AmpSqliteReader(outputPath);
      try {
        return reader.allRows('external_identifiers').map((row) => `${row.entity_type}:${row.value}`).sort();
      } finally {
        reader.close();
      }
    };
    expect(await identifiers('part2-a.amp')).toEqual(await identifiers('part2-b.amp'));

    // Datasets recorded before part 2 have none of the new keys.
    const legacyOutput = join(workDir, 'part1-only.amp');
    const legacy = sampleDataset();
    delete (legacy as Partial<SnipeItFeedDataset>).licenses;
    const { rowCounts } = await produceSnipeItAmpFromDataset(legacy, { outputPath: legacyOutput, namespace: 'legacy', defaultCurrency: 'EUR' });
    expect(rowCounts.licenses).toBeUndefined();
    expect(rowCounts.stock_locations).toBeUndefined();
    expect(validateAmpPackage(legacyOutput).valid).toBe(true);
  });
});
