import { describe, expect, it } from 'vitest';
import {
  buildAssetMatchIndexFromRows,
  DEFAULT_ASSET_MATCH_KEYS,
  extractMacAddresses,
  matchAssetFromIndex,
  normalizeAssetHostnameOrName,
  normalizeAssetSerial,
  normalizeAssetTag,
  normalizeMacAddress,
} from './assetMatchResolver';

describe('assetMatchResolver normalizers', () => {
  it('normalizes serial numbers with trim and case-folding', () => {
    expect(normalizeAssetSerial('  SN-AbC-123  ')).toBe('sn-abc-123');
    expect(normalizeAssetSerial('\tXYZ999\n')).toBe('xyz999');
    expect(normalizeAssetSerial('   ')).toBeNull();
    expect(normalizeAssetSerial('')).toBeNull();
    expect(normalizeAssetSerial(null)).toBeNull();
    expect(normalizeAssetSerial(undefined)).toBeNull();
    expect(normalizeAssetSerial(12345)).toBeNull();
  });

  it('normalizes single MAC addresses across formats and rejects invalid lengths', () => {
    expect(normalizeMacAddress('AA:BB:CC:DD:EE:FF')).toBe('aabbccddeeff');
    expect(normalizeMacAddress('aa-bb-cc-dd-ee-ff')).toBe('aabbccddeeff');
    expect(normalizeMacAddress('aabb.ccdd.eeff')).toBe('aabbccddeeff');
    expect(normalizeMacAddress('AA BB CC DD EE FF')).toBe('aabbccddeeff');
    expect(normalizeMacAddress('aabbccddeeff')).toBe('aabbccddeeff');
    expect(normalizeMacAddress('aa:bb:cc:dd:ee')).toBeNull(); // 10 hex chars
    expect(normalizeMacAddress('aa:bb:cc:dd:ee:ff:00')).toBeNull(); // 14 hex chars
    expect(normalizeMacAddress('GG:HH:II:JJ:KK:LL')).toBeNull();
    expect(normalizeMacAddress('')).toBeNull();
    expect(normalizeMacAddress(null)).toBeNull();
  });

  it('extracts and deduplicates MAC addresses from strings, delimited lists, arrays, and objects', () => {
    expect(
      extractMacAddresses('AA:BB:CC:DD:EE:FF, 11-22-33-44-55-66; aa.bb.cc.dd.ee.ff')
    ).toEqual(['aabbccddeeff', '112233445566']);

    expect(
      extractMacAddresses('00:11:22:33:44:55 66:77:88:99:aa:bb')
    ).toEqual(['001122334455', '66778899aabb']);

    expect(
      extractMacAddresses([
        'AA:BB:CC:DD:EE:01',
        { mac_address: 'aa-bb-cc-dd-ee-02' },
        { mac: 'aabb.ccdd.ee03' },
        { macAddress: 'AABBCCDDEE04' },
        { mac_address: 'invalid-mac' },
        null,
      ])
    ).toEqual(['aabbccddee01', 'aabbccddee02', 'aabbccddee03', 'aabbccddee04']);

    expect(
      extractMacAddresses({
        primary_mac: '00:aa:bb:cc:dd:01',
        mac_addresses: ['00:aa:bb:cc:dd:01', '00:aa:bb:cc:dd:02'],
        network_interfaces: [{ macAddress: '00:aa:bb:cc:dd:03' }],
      })
    ).toEqual(['00aabbccdd01', '00aabbccdd02', '00aabbccdd03']);
  });

  it('re-exports normalizeAssetTag from assetNumbering', () => {
    expect(normalizeAssetTag('  ast-0042  ')).toBe('AST-0042');
    expect(normalizeAssetTag('   ')).toBe('');
  });

  it('normalizes hostnames and names with trailing dot strip, whitespace collapse, and lowercase', () => {
    expect(normalizeAssetHostnameOrName('  Web01.Acme.LOCAL.  ')).toBe('web01.acme.local');
    expect(normalizeAssetHostnameOrName('Finance   Laptop\t01...')).toBe('finance laptop 01');
    expect(normalizeAssetHostnameOrName('   ...   ')).toBeNull();
    expect(normalizeAssetHostnameOrName('')).toBeNull();
    expect(normalizeAssetHostnameOrName(null)).toBeNull();
  });
});

describe('matchAssetFromIndex', () => {
  const clientA = '11111111-1111-1111-1111-111111111111';
  const clientB = '22222222-2222-2222-2222-222222222222';

  const baseIndex = buildAssetMatchIndexFromRows({
    assets: [
      {
        asset_id: '00000000-0000-0000-0000-000000000001',
        client_id: clientA,
        name: 'Laptop Alpha',
        serial_number: 'SN-ALPHA-1',
        asset_tag: 'AST-001',
        asset_tag_normalized: 'AST-001',
        asset_tag_managed: true,
        attributes: {
          mac_address: 'AA:BB:CC:00:00:01',
          hostname: 'laptop-alpha.corp.local.',
        },
      },
      {
        asset_id: '00000000-0000-0000-0000-000000000002',
        client_id: clientA,
        name: 'Server Beta',
        serial_number: 'SN-DUP',
        asset_tag: '  ast-002 ',
        asset_tag_managed: false,
        attributes: {
          network_interfaces: [{ macAddress: 'AA:BB:CC:00:00:02' }],
        },
      },
      {
        asset_id: '00000000-0000-0000-0000-000000000003',
        client_id: clientA,
        name: 'Workstation Gamma',
        serial_number: 'sn-dup',
        asset_tag: 'AST-003',
        asset_tag_normalized: 'AST-003',
        asset_tag_managed: true,
        attributes: {},
      },
      {
        asset_id: '00000000-0000-0000-0000-000000000004',
        client_id: clientB,
        name: 'Shared Hostname',
        serial_number: null,
        asset_tag: 'AST-004',
        asset_tag_managed: false,
        attributes: {},
      },
      {
        asset_id: '00000000-0000-0000-0000-000000000005',
        client_id: clientA,
        name: 'Stock Unit Device',
        serial_number: null,
        asset_tag: 'AST-005',
        asset_tag_managed: false,
        attributes: {},
      },
    ],
    serverAssets: [
      {
        asset_id: '00000000-0000-0000-0000-000000000002',
        network_interfaces: [{ mac: '11:22:33:44:55:02' }],
        system_info: { hostname: 'srv-beta.internal', primary_mac: '11:22:33:44:55:22' },
      },
    ],
    workstationAssets: [
      {
        asset_id: '00000000-0000-0000-0000-000000000003',
        system_info: { hostname: 'ws-gamma.internal', mac_addresses: ['11:22:33:44:55:03'] },
      },
    ],
    assetFacts: [
      {
        asset_id: '00000000-0000-0000-0000-000000000004',
        value_text: '11-22-33-44-55-04',
        value_json: ['11:22:33:44:55:44'],
      },
    ],
    stockUnits: [
      {
        asset_id: '00000000-0000-0000-0000-000000000005',
        mac_address: '1122.3344.5505',
      },
    ],
  });

  it('uses the canonical default key order', () => {
    expect(DEFAULT_ASSET_MATCH_KEYS).toEqual(['serial', 'mac', 'asset_tag', 'hostname_or_name']);
  });

  it('matches by serial first before mac, asset_tag, or hostname_or_name', () => {
    const result = matchAssetFromIndex(baseIndex, {
      clientId: clientA,
      serialNumber: '  sn-alpha-1 ',
      macAddresses: '11:22:33:44:55:02', // belongs to asset 2
      assetTag: 'AST-005', // belongs to asset 5
      name: 'Workstation Gamma', // belongs to asset 3
    });

    expect(result).toEqual({
      outcome: 'matched',
      matchKey: 'serial',
      assetId: '00000000-0000-0000-0000-000000000001',
      candidates: [
        {
          entityType: 'asset',
          entityId: '00000000-0000-0000-0000-000000000001',
          displayName: 'Laptop Alpha',
        },
      ],
    });
  });

  it('matches MAC addresses across attributes, server_assets, workstation_assets, asset_facts, and stock_units', () => {
    expect(
      matchAssetFromIndex(baseIndex, { macAddresses: 'aa-bb-cc-00-00-01' })
    ).toMatchObject({ outcome: 'matched', matchKey: 'mac', assetId: '00000000-0000-0000-0000-000000000001' });

    expect(
      matchAssetFromIndex(baseIndex, { macAddresses: '1122.3344.5502' })
    ).toMatchObject({ outcome: 'matched', matchKey: 'mac', assetId: '00000000-0000-0000-0000-000000000002' });

    expect(
      matchAssetFromIndex(baseIndex, { macAddresses: '11:22:33:44:55:22' })
    ).toMatchObject({ outcome: 'matched', matchKey: 'mac', assetId: '00000000-0000-0000-0000-000000000002' });

    expect(
      matchAssetFromIndex(baseIndex, { macAddresses: '11-22-33-44-55-03' })
    ).toMatchObject({ outcome: 'matched', matchKey: 'mac', assetId: '00000000-0000-0000-0000-000000000003' });

    expect(
      matchAssetFromIndex(baseIndex, { macAddresses: '11:22:33:44:55:44' })
    ).toMatchObject({ outcome: 'matched', matchKey: 'mac', assetId: '00000000-0000-0000-0000-000000000004' });

    expect(
      matchAssetFromIndex(baseIndex, { macAddresses: '11:22:33:44:55:05' })
    ).toMatchObject({ outcome: 'matched', matchKey: 'mac', assetId: '00000000-0000-0000-0000-000000000005' });
  });

  it('deduplicates multiple candidate MACs that point to the same asset', () => {
    const result = matchAssetFromIndex(baseIndex, {
      macAddresses: ['AA:BB:CC:00:00:02', '11:22:33:44:55:02', '11:22:33:44:55:22'],
    });
    expect(result).toMatchObject({
      outcome: 'matched',
      matchKey: 'mac',
      assetId: '00000000-0000-0000-0000-000000000002',
    });
  });

  it('matches asset_tag using normalized effective tag for both managed and unmanaged rows', () => {
    expect(
      matchAssetFromIndex(baseIndex, { assetTag: '  ast-002  ' })
    ).toMatchObject({
      outcome: 'matched',
      matchKey: 'asset_tag',
      assetId: '00000000-0000-0000-0000-000000000002',
    });
    expect(
      matchAssetFromIndex(baseIndex, { assetTag: 'ast-003' })
    ).toMatchObject({
      outcome: 'matched',
      matchKey: 'asset_tag',
      assetId: '00000000-0000-0000-0000-000000000003',
    });
  });

  it('matches hostname_or_name within client and skips it when clientId is absent or differs', () => {
    expect(
      matchAssetFromIndex(baseIndex, { clientId: clientA, hostname: 'LAPTOP-ALPHA.corp.local' })
    ).toMatchObject({
      outcome: 'matched',
      matchKey: 'hostname_or_name',
      assetId: '00000000-0000-0000-0000-000000000001',
    });

    expect(
      matchAssetFromIndex(baseIndex, { clientId: clientA, hostname: 'SRV-BETA.internal.' })
    ).toMatchObject({
      outcome: 'matched',
      matchKey: 'hostname_or_name',
      assetId: '00000000-0000-0000-0000-000000000002',
    });

    expect(
      matchAssetFromIndex(baseIndex, { clientId: clientA, name: '  ws-gamma.internal  ' })
    ).toMatchObject({
      outcome: 'matched',
      matchKey: 'hostname_or_name',
      assetId: '00000000-0000-0000-0000-000000000003',
    });

    // Missing clientId -> skip hostname_or_name
    expect(
      matchAssetFromIndex(baseIndex, { name: 'Laptop Alpha', hostname: 'laptop-alpha.corp.local' })
    ).toEqual({
      outcome: 'new',
      matchKey: null,
      assetId: null,
      candidates: [],
    });

    // Different client -> no match
    expect(
      matchAssetFromIndex(baseIndex, { clientId: clientA, name: 'Shared Hostname' })
    ).toEqual({
      outcome: 'new',
      matchKey: null,
      assetId: null,
      candidates: [],
    });
  });

  it('short-circuits on first-key conflict without falling through to later unique keys', () => {
    const result = matchAssetFromIndex(baseIndex, {
      clientId: clientA,
      serialNumber: 'SN-DUP', // matches both asset 2 and asset 3
      assetTag: 'AST-002', // uniquely identifies asset 2 — must NOT be used!
      macAddresses: '11:22:33:44:55:02', // uniquely identifies asset 2 — must NOT be used!
    });

    expect(result).toEqual({
      outcome: 'conflict',
      matchKey: 'serial',
      assetId: null,
      candidates: [
        {
          entityType: 'asset',
          entityId: '00000000-0000-0000-0000-000000000002',
          displayName: 'Server Beta',
        },
        {
          entityType: 'asset',
          entityId: '00000000-0000-0000-0000-000000000003',
          displayName: 'Workstation Gamma',
        },
      ],
    });
  });

  it('returns conflict when two candidate MACs match two distinct assets', () => {
    const result = matchAssetFromIndex(baseIndex, {
      macAddresses: ['AA:BB:CC:00:00:01', '11:22:33:44:55:02'],
      assetTag: 'AST-001',
    });

    expect(result.outcome).toBe('conflict');
    expect(result.matchKey).toBe('mac');
    expect(result.assetId).toBeNull();
    expect(result.candidates.map((c) => c.entityId)).toEqual([
      '00000000-0000-0000-0000-000000000001',
      '00000000-0000-0000-0000-000000000002',
    ]);
  });

  it('supports subset key ordering for S44 callers (serial then asset_tag only)', () => {
    // MAC and hostname would match asset 1, but restricted to ['serial', 'asset_tag'] -> new
    expect(
      matchAssetFromIndex(
        baseIndex,
        {
          clientId: clientA,
          macAddresses: 'AA:BB:CC:00:00:01',
          hostname: 'laptop-alpha.corp.local',
          name: 'Laptop Alpha',
        },
        { keys: ['serial', 'asset_tag'] }
      )
    ).toEqual({
      outcome: 'new',
      matchKey: null,
      assetId: null,
      candidates: [],
    });

    // When asset_tag is provided with unmatched serial, matches asset_tag
    expect(
      matchAssetFromIndex(
        baseIndex,
        {
          serialNumber: 'SN-UNMATCHED',
          macAddresses: '11:22:33:44:55:02',
          assetTag: 'ast-005',
        },
        { keys: ['serial', 'asset_tag'] }
      )
    ).toMatchObject({
      outcome: 'matched',
      matchKey: 'asset_tag',
      assetId: '00000000-0000-0000-0000-000000000005',
    });
  });
});
