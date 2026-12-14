import { describe, expect, it } from 'vitest';
import {
  projectAssetReadFields,
  removeAssetReadMaskedFields,
  restoreAssetReadMaskedDescendants,
} from './projectAssetReadFields';

describe('projectAssetReadFields', () => {
  const response = {
    asset_id: 'a1', name: 'Server', serial_number: 'BASE-SECRET', vendor_id: 'v1', vendor_name: 'Secret Vendor',
    client: { client_id: 'c1', client_name: 'Visible Client' },
    attributes: { hudu_fields: { password: 'JSON-SECRET', public: 'visible' } },
    workstation: { serial_number: 'EXT-SECRET', cpu_cores: 8 },
    relationships: [{ name: 'Related device secret', child_asset_id: 'a2' }],
  };

  it('removes base, nested extension, JSON attribute and derived alias paths without changing visible fields', () => {
    expect(projectAssetReadFields(response, [
      'assets.serial_number', 'workstation.serial_number', 'attributes.hudu_fields.password',
      'vendor_id', 'relationships.name',
    ])).toEqual({
      asset_id: 'a1', name: 'Server', vendor_name: undefined,
      client: { client_id: 'c1', client_name: 'Visible Client' },
      attributes: { hudu_fields: { public: 'visible' } },
      workstation: { cpu_cores: 8 },
      relationships: [{ child_asset_id: 'a2' }],
    });
  });

  it('preserves all fields when the authorization decision has no redactions', () => {
    expect(projectAssetReadFields(response, [])).toEqual(response);
  });

  it('applies implicit nested-array masks and masks whole elements without shifting indices', () => {
    const value = {
      attributes: { entries: [{ secret: 'first-secret', public: 'first' }, { secret: 'second-secret', public: 'second' }] },
      network_device: { vlan_config: { entries: [{ secret: 'extension-secret', public: 'extension' }] } },
    };
    expect(projectAssetReadFields(value, [
      'attributes.entries.secret',
      'network_device.vlan_config.entries.0',
    ])).toEqual({
      attributes: { entries: [{ public: 'first' }, { public: 'second' }] },
      network_device: { vlan_config: { entries: [null] } },
    });
  });

  it('masks field-labelled historical deltas when a redaction covers an ancestor path', () => {
    expect(projectAssetReadFields({
      changes: [{ field: 'workstation.serial_number', before: 'SECRET', after: 'SECRET2' }],
    }, ['workstation'])).toEqual({ changes: [{ field: 'workstation.serial_number' }] });
  });

  it('keeps labelled history values at different explicit array indices', () => {
    expect(projectAssetReadFields({
      changes: [
        { field: 'attributes.entries.0.secret', before: 'SECRET', after: 'SECRET2' },
        { field: 'attributes.entries.1.secret', before: 'visible', after: 'visible2' },
      ],
    }, ['attributes.entries.0.secret'])).toEqual({
      changes: [
        { field: 'attributes.entries.0.secret' },
        { field: 'attributes.entries.1.secret', before: 'visible', after: 'visible2' },
      ],
    });
  });

  it('matches dotted extension and attribute paths below history wrappers and retains sibling values', () => {
    expect(projectAssetReadFields({
      changes: {
        fields: {
          workstation: { serial_number: { before: 'SECRET', after: 'SECRET2' }, os_version: 'keep-os' },
          attributes: { hudu_fields: { password: 'SECRET-PASSWORD', public_note: 'keep-note' } },
        },
        maintenance_data: {
          workstation: { serial_number: 'SECRET-MAINTENANCE', os_version: 'keep-maintenance-os' },
          attributes: { hudu_fields: { password: 'SECRET-MAINTENANCE-PASSWORD', public_note: 'keep-maintenance-note' } },
        },
      },
    }, ['workstation.serial_number', 'attributes.hudu_fields.password'])).toEqual({
      changes: {
        fields: {
          workstation: { os_version: 'keep-os' },
          attributes: { hudu_fields: { public_note: 'keep-note' } },
        },
        maintenance_data: {
          workstation: { os_version: 'keep-maintenance-os' },
          attributes: { hudu_fields: { public_note: 'keep-maintenance-note' } },
        },
      },
    });
  });

  it('preserves Date and other non-plain values when projecting a list row', () => {
    const observedAt = new Date('2026-10-21T12:34:56.000Z');
    const marker = new Map([['key', 'value']]);
    const result = projectAssetReadFields({ created_at: observedAt, marker, name: 'visible' }, []);
    expect(result.created_at).toBe(observedAt);
    expect(result.created_at).toBeInstanceOf(Date);
    expect(result.marker).toBe(marker);
  });

  it('masks both sides of duplicated response aliases without matching same-named nested fields broadly', () => {
    const asset = {
      contact_name_id: 'contact-1', contact_name: 'Contact Secret',
      client_name: 'Client Secret', client: { client_name: 'Client Secret' },
      workstation: { serial_number: 'Extension Secret' },
      unrelated: { serial_number: 'Must remain' },
    };
    expect(projectAssetReadFields(asset, ['contact_name_id', 'client.client_name'])).toEqual({
      workstation: { serial_number: 'Extension Secret' },
      unrelated: { serial_number: 'Must remain' },
    });
    expect(projectAssetReadFields(asset, ['contact_name', 'client_name'])).toEqual({
      workstation: { serial_number: 'Extension Secret' },
      unrelated: { serial_number: 'Must remain' },
    });
  });

  it('masks duplicated client identifiers from either path and expands a client ancestor to its flat alias', () => {
    const asset = {
      client_id: 'client-secret', client_name: 'Client Secret',
      client: { client_id: 'client-secret', client_name: 'Client Secret', unrelated: 'keep' },
      unrelated: { client_id: 'not-an-alias', client_name: 'keep' },
    };
    expect(projectAssetReadFields(asset, ['client_id'])).toEqual({
      client_name: 'Client Secret', client: { client_name: 'Client Secret', unrelated: 'keep' },
      unrelated: { client_id: 'not-an-alias', client_name: 'keep' },
    });
    expect(projectAssetReadFields(asset, ['client.client_id'])).toEqual({
      client_name: 'Client Secret', client: { client_name: 'Client Secret', unrelated: 'keep' },
      unrelated: { client_id: 'not-an-alias', client_name: 'keep' },
    });
    expect(projectAssetReadFields(asset, ['client'])).toEqual({
      unrelated: { client_id: 'not-an-alias', client_name: 'keep' },
    });
  });

  it('omits the derived client summary when its display name is redacted', () => {
    expect(projectAssetReadFields({
      client_id: 'client-1',
      client_name: 'Hidden Client',
      client: { client_id: 'client-1', client_logo_url: 'https://example.test/logo.png' },
    }, ['client_name'])).toEqual({
      client_id: 'client-1',
    });
  });

  it('strips derived owner, holder, and physical_location when their source fields are redacted', () => {
    const record = {
      asset_id: 'a1',
      name: 'Laptop',
      ownership: 'client',
      client_id: 'c1',
      client_name: 'Acme',
      owner: { kind: 'client', client_id: 'c1', name: 'Acme' },
      holder_kind: 'contact',
      holder_id: 'ct1',
      contact_name_id: 'ct1',
      contact_name: 'Jane Doe',
      holder: { kind: 'contact', id: 'ct1', name: 'Jane Doe', client_id: 'c1' },
      location_id: 'loc1',
      location: 'HQ',
      physical_location: {
        source: 'custody',
        custody_id: 'cus1',
        custody_state: 'in_office',
        stock_location_id: 'sl1',
        stock_location_name: 'Bench',
        bin: 'B1',
        location_id: null,
        location_name: null,
        label: 'Bench / B1',
      },
    };

    for (const redaction of ['ownership', 'client_id', 'client_name', 'owner']) {
      const projected = projectAssetReadFields(record, [redaction]) as Record<string, unknown>;
      expect(projected.owner, `redaction=${redaction}`).toBeUndefined();
      expect(projected.holder, `redaction=${redaction}`).toEqual(record.holder);
      expect(projected.physical_location, `redaction=${redaction}`).toEqual(record.physical_location);
    }

    for (const redaction of ['holder_kind', 'holder_id', 'contact_name_id', 'contact_name', 'holder']) {
      const projected = projectAssetReadFields(record, [redaction]) as Record<string, unknown>;
      expect(projected.holder, `redaction=${redaction}`).toBeUndefined();
      expect(projected.owner, `redaction=${redaction}`).toEqual(record.owner);
      expect(projected.physical_location, `redaction=${redaction}`).toEqual(record.physical_location);
    }

    for (const redaction of ['location_id', 'location', 'asset_custody.bin', 'stock_locations.name', 'physical_location']) {
      const projected = projectAssetReadFields(record, [redaction]) as Record<string, unknown>;
      expect(projected.physical_location, `redaction=${redaction}`).toBeUndefined();
      expect(projected.owner, `redaction=${redaction}`).toEqual(record.owner);
      expect(projected.holder, `redaction=${redaction}`).toEqual(record.holder);
    }
  });
});

describe('removeAssetReadMaskedFields', () => {
  it('removes masked leaves but retains permitted siblings and handles a masked parent', () => {
    expect(removeAssetReadMaskedFields({
      purchase_cost: null,
      attributes: { private_note: 'hidden', public_note: 'visible' },
      workstation: { serial_number: 'hidden', os_version: 'visible' },
    }, ['purchase_cost', 'attributes.private_note', 'workstation.serial_number'])).toEqual({
      attributes: { public_note: 'visible' },
      workstation: { os_version: 'visible' },
    });
    expect(removeAssetReadMaskedFields({ attributes: { private_note: 'hidden' } }, ['attributes'])).toEqual({});
  });

  it('filters implicit array descendants and keeps whole-element placeholders at their indices', () => {
    expect(removeAssetReadMaskedFields({
      attributes: { entries: [{ secret: 'hidden', public: 'visible' }, { secret: 'hidden-2', public: 'visible-2' }] },
      network_device: { vlan_config: { entries: [{ secret: 'hidden', public: 'visible' }, { public: 'keep' }] } },
    }, ['attributes.entries.secret', 'network_device.vlan_config.entries.0'])).toEqual({
      attributes: { entries: [{ public: 'visible' }, { public: 'visible-2' }] },
      network_device: { vlan_config: { entries: [null, { public: 'keep' }] } },
    });
  });
});

describe('restoreAssetReadMaskedDescendants', () => {
  it('restores hidden descendants under object replacements without overwriting public siblings', () => {
    expect(restoreAssetReadMaskedDescendants(
      { attributes: { config: { public: 'new' } } },
      { attributes: { config: { secret: 'KEEP', public: 'old' } } },
      ['attributes.config.secret'],
    )).toEqual({ attributes: { config: { secret: 'KEEP', public: 'new' } } });
  });

  it('keeps an ancestor replacement when its shape cannot retain a masked descendant', () => {
    expect(restoreAssetReadMaskedDescendants(
      { attributes: { config: 'replacement' } },
      { attributes: { config: { secret: 'KEEP', public: 'old' } } },
      ['attributes.config.secret'],
    )).toEqual({ attributes: { config: { secret: 'KEEP', public: 'old' } } });
  });

  it('restores masked array items only at a stable shape and preserves a replaced array safely', () => {
    const stored = { attributes: { entries: [{ secret: 'KEEP', public: 'old' }] } };
    expect(restoreAssetReadMaskedDescendants(
      { attributes: { entries: [{ public: 'new' }] } },
      stored,
      ['attributes.entries.0.secret'],
    )).toEqual({ attributes: { entries: [{ secret: 'KEEP', public: 'new' }] } });
    expect(restoreAssetReadMaskedDescendants(
      { attributes: { entries: [] } },
      stored,
      ['attributes.entries.0.secret'],
    )).toEqual(stored);
  });

  it('restores implicit nested-array descendants and whole elements for attributes and extensions', () => {
    const stored = {
      attributes: { entries: [{ secret: 'KEEP-1', public: 'old-1' }, { secret: 'KEEP-2', public: 'old-2' }] },
      network_device: { vlan_config: { entries: [{ secret: 'EXT-KEEP', public: 'old' }] } },
    };
    expect(restoreAssetReadMaskedDescendants({
      attributes: { entries: [{ public: 'new-1' }, { public: 'new-2' }] },
      network_device: { vlan_config: { entries: [{ public: 'extension-new' }] } },
    }, stored, [
      'attributes.entries.secret',
      'network_device.vlan_config.entries.secret',
    ])).toEqual({
      attributes: { entries: [{ secret: 'KEEP-1', public: 'new-1' }, { secret: 'KEEP-2', public: 'new-2' }] },
      network_device: { vlan_config: { entries: [{ secret: 'EXT-KEEP', public: 'extension-new' }] } },
    });

    expect(restoreAssetReadMaskedDescendants({
      attributes: { entries: [null, { public: 'new-2' }] },
      network_device: { vlan_config: { entries: [null] } },
    }, stored, [
      'attributes.entries.0',
      'network_device.vlan_config.entries.0',
    ])).toEqual({
      attributes: { entries: [{ secret: 'KEEP-1', public: 'old-1' }, { public: 'new-2' }] },
      network_device: { vlan_config: { entries: [{ secret: 'EXT-KEEP', public: 'old' }] } },
    });
  });

  it('leaves ordinary updates unchanged when no redactions apply', () => {
    const candidate = { attributes: { config: { public: 'new' } } };
    expect(restoreAssetReadMaskedDescendants(candidate, { attributes: { config: { secret: 'KEEP' } } }, [])).toEqual(candidate);
  });
});
