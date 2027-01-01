import { describe, expect, it } from 'vitest';

import {
  ENTRA_MAPPING_PARTITION_CRITERIA_VERSION,
  decodeEntraMappingPartitionCriteria,
  encodeEntraMappingPartitionCriteria,
  mapEntraClientTenantMappingRow,
  normalizeEntraMappingPartitionCriteria,
  toNullableBooleanValue,
  type EntraClientTenantMappingRow,
  type EntraMappingPartitionCriteria,
} from '@ee/lib/integrations/entra';

function buildBaseMappingRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenant: '00000000-0000-4000-8000-000000000001',
    mapping_id: '00000000-0000-4000-8000-000000000010',
    managed_tenant_id: '00000000-0000-4000-8000-000000000020',
    client_id: '00000000-0000-4000-8000-000000000030',
    mapping_state: 'mapped',
    confidence_score: 98.5,
    client_portal_entra_provisioning_mode: 'inherit',
    client_portal_entitlement_group_id: null,
    client_portal_entitlement_membership_mode: 'transitive',
    client_portal_default_role_name: null,
    client_portal_workflow_target: null,
    client_portal_workflow_config: null,
    is_active: true,
    decided_by: null,
    decided_at: null,
    created_at: '2026-12-20T00:00:00.000Z',
    updated_at: '2026-12-20T00:00:00.000Z',
    ...overrides,
  };
}

describe('Entra mapping partition criteria codec & row mapper', () => {
  describe('partition_criteria decode / normalize / encode', () => {
    it('maps null and undefined to null for legacy unpartitioned rows', () => {
      expect(decodeEntraMappingPartitionCriteria(null)).toBeNull();
      expect(decodeEntraMappingPartitionCriteria(undefined)).toBeNull();
      expect(normalizeEntraMappingPartitionCriteria(null)).toBeNull();
      expect(normalizeEntraMappingPartitionCriteria(undefined)).toBeNull();
      expect(encodeEntraMappingPartitionCriteria(null)).toBeNull();
      expect(encodeEntraMappingPartitionCriteria(undefined)).toBeNull();
    });

    it('normalizes, deduplicates, and round-trips v1 criteria while keeping emailDomains and upnSuffixes distinct', () => {
      const encoded = encodeEntraMappingPartitionCriteria({
        version: ENTRA_MAPPING_PARTITION_CRITERIA_VERSION,
        groupIds: ['  grp-alpha-1  ', 'grp-Beta-2', 'grp-alpha-1'],
        emailDomains: ['  Alpha.Example.COM ', 'alpha.example.com', 'a.co'],
        upnSuffixes: ['  Tenant.OnMicrosoft.COM  ', 'tenant.onmicrosoft.com'],
        departments: ['  Finance  ', 'FINANCE', 'Engineering'],
        companyNames: ['  Acme Corp  ', 'acme corp', 'Acme Holdings'],
      });

      expect(typeof encoded).toBe('string');

      const expected: EntraMappingPartitionCriteria = {
        version: 1,
        groupIds: ['grp-alpha-1', 'grp-Beta-2'],
        emailDomains: ['alpha.example.com', 'a.co'],
        upnSuffixes: ['tenant.onmicrosoft.com'],
        departments: ['finance', 'engineering'],
        companyNames: ['acme corp', 'acme holdings'],
      };

      // Round-trip from JSON string
      expect(decodeEntraMappingPartitionCriteria(encoded)).toEqual(expected);
      // Round-trip from already-parsed JSONB object (as returned by pg/Knex)
      expect(decodeEntraMappingPartitionCriteria(JSON.parse(encoded!))).toEqual(expected);
      // emailDomains and upnSuffixes remain strictly separate
      expect(expected.emailDomains).not.toContain('tenant.onmicrosoft.com');
      expect(expected.upnSuffixes).not.toContain('alpha.example.com');
    });

    it('defaults omitted optional selector arrays to empty arrays', () => {
      const decoded = decodeEntraMappingPartitionCriteria({
        version: 1,
        groupIds: ['group-1'],
      });

      expect(decoded).toEqual({
        version: 1,
        groupIds: ['group-1'],
        emailDomains: [],
        upnSuffixes: [],
        departments: [],
        companyNames: [],
      });
    });

    it('fails fast on unsupported schema versions', () => {
      expect(() => decodeEntraMappingPartitionCriteria({ version: 2 })).toThrow(
        /Unsupported partition_criteria version/
      );
      expect(() => decodeEntraMappingPartitionCriteria({ version: 0 })).toThrow(
        /Unsupported partition_criteria version/
      );
      expect(() => decodeEntraMappingPartitionCriteria({ version: '1' })).toThrow(
        /Unsupported partition_criteria version/
      );
      expect(() => decodeEntraMappingPartitionCriteria({})).toThrow(
        /Unsupported partition_criteria version/
      );
    });

    it('fails fast on malformed payloads, non-objects, unknown fields, and bad field types', () => {
      expect(() => decodeEntraMappingPartitionCriteria('{not-json')).toThrow(
        /Invalid partition_criteria JSON/
      );
      expect(() => decodeEntraMappingPartitionCriteria('null')).toThrow(
        /Expected partition_criteria to be a plain object or null/
      );
      expect(() => decodeEntraMappingPartitionCriteria([])).toThrow(
        /Expected partition_criteria to be a plain object or null/
      );
      expect(() => decodeEntraMappingPartitionCriteria(42)).toThrow(
        /Expected partition_criteria to be a plain object or null/
      );
      expect(() =>
        decodeEntraMappingPartitionCriteria({
          version: 1,
          domains: ['contoso.com'],
        })
      ).toThrow(/Unsupported partition_criteria field\(s\): domains/);
      expect(() =>
        decodeEntraMappingPartitionCriteria({
          version: 1,
          emailDomains: 'contoso.com',
        })
      ).toThrow(/Expected partition_criteria\.emailDomains to be an array of strings/);
      expect(() =>
        decodeEntraMappingPartitionCriteria({
          version: 1,
          groupIds: null,
        })
      ).toThrow(/Expected partition_criteria\.groupIds to be an array of strings/);
      expect(() =>
        decodeEntraMappingPartitionCriteria({
          version: 1,
          groupIds: [123],
        })
      ).toThrow(/Expected partition_criteria\.groupIds\[0\] to be a non-empty string/);
      expect(() =>
        decodeEntraMappingPartitionCriteria({
          version: 1,
          departments: ['   '],
        })
      ).toThrow(/Expected partition_criteria\.departments\[0\] to be a non-empty string/);
    });

    it('rejects partial, wildcard, email-address, and malformed domains in emailDomains and upnSuffixes', () => {
      const invalidDomains = [
        '@contoso.com',
        'user@contoso.com',
        '*.contoso.com',
        'contoso',
        '.contoso.com',
        'contoso.com.',
        'contoso..com',
        'contoso com',
        '-contoso.com',
        'contoso-.com',
      ];

      for (const badDomain of invalidDomains) {
        expect(() =>
          encodeEntraMappingPartitionCriteria({
            version: 1,
            emailDomains: [badDomain],
          })
        ).toThrow(/Invalid domain in partition_criteria\.emailDomains\[0\]/);

        expect(() =>
          encodeEntraMappingPartitionCriteria({
            version: 1,
            upnSuffixes: [badDomain],
          })
        ).toThrow(/Invalid domain in partition_criteria\.upnSuffixes\[0\]/);
      }
    });
  });

  describe('tri-state deactivate_excluded_contacts mapping', () => {
    it('preserves null, false, and true distinctly', () => {
      expect(toNullableBooleanValue(null, 'deactivate_excluded_contacts')).toBeNull();
      expect(toNullableBooleanValue(undefined, 'deactivate_excluded_contacts')).toBeNull();
      expect(toNullableBooleanValue(false, 'deactivate_excluded_contacts')).toBe(false);
      expect(toNullableBooleanValue(true, 'deactivate_excluded_contacts')).toBe(true);
      expect(toNullableBooleanValue('false', 'deactivate_excluded_contacts')).toBe(false);
      expect(toNullableBooleanValue('true', 'deactivate_excluded_contacts')).toBe(true);
      expect(toNullableBooleanValue(0, 'deactivate_excluded_contacts')).toBe(false);
      expect(toNullableBooleanValue(1, 'deactivate_excluded_contacts')).toBe(true);
    });

    it('fails fast on invalid tri-state boolean values', () => {
      expect(() => toNullableBooleanValue('yes', 'deactivate_excluded_contacts')).toThrow(
        /Expected deactivate_excluded_contacts to be a boolean or null/
      );
      expect(() => toNullableBooleanValue(2, 'deactivate_excluded_contacts')).toThrow(
        /Expected deactivate_excluded_contacts to be a boolean or null/
      );
      expect(() => toNullableBooleanValue({}, 'deactivate_excluded_contacts')).toThrow(
        /Expected deactivate_excluded_contacts to be a boolean or null/
      );
    });
  });

  describe('mapEntraClientTenantMappingRow', () => {
    it('defaults omitted S1 columns cleanly for backward-compatible partial row fixtures', () => {
      const mapped: EntraClientTenantMappingRow = mapEntraClientTenantMappingRow(
        buildBaseMappingRow()
      );

      expect(mapped.partition_criteria).toBeNull();
      expect(mapped.deactivate_excluded_contacts).toBeNull();
      expect(mapped.revision).toBe(1);
    });

    it('maps explicit partition_criteria, false vs true deactivate_excluded_contacts, and integer revision', () => {
      const mappedFalse = mapEntraClientTenantMappingRow(
        buildBaseMappingRow({
          partition_criteria: {
            version: 1,
            groupIds: ['  g-1  '],
            emailDomains: ['Sub.Acme.Test'],
            upnSuffixes: ['acme.onmicrosoft.com'],
            departments: ['Support'],
            companyNames: ['Acme East'],
          },
          deactivate_excluded_contacts: false,
          revision: 4,
        })
      );

      expect(mappedFalse.partition_criteria).toEqual({
        version: 1,
        groupIds: ['g-1'],
        emailDomains: ['sub.acme.test'],
        upnSuffixes: ['acme.onmicrosoft.com'],
        departments: ['support'],
        companyNames: ['acme east'],
      });
      expect(mappedFalse.deactivate_excluded_contacts).toBe(false);
      expect(mappedFalse.revision).toBe(4);

      const mappedTrue = mapEntraClientTenantMappingRow(
        buildBaseMappingRow({
          deactivate_excluded_contacts: true,
          revision: '12',
        })
      );
      expect(mappedTrue.deactivate_excluded_contacts).toBe(true);
      expect(mappedTrue.revision).toBe(12);
    });

    it('fails fast on invalid revision values', () => {
      for (const badRevision of [null, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '0', '-3', 'abc', true]) {
        expect(() =>
          mapEntraClientTenantMappingRow(buildBaseMappingRow({ revision: badRevision }))
        ).toThrow(/Expected revision to be a positive integer/);
      }
    });
  });
});
