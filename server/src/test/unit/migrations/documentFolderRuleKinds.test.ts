import { describe, expect, it } from 'vitest';
import {
  DOCUMENT_TARGET_TYPES,
  NATIVE_FOLDER_RULE_KIND_PREFIX,
  folderRuleEntityType,
  nativeFolderRuleKind,
} from '@alga-psa/jobs/lib/migrations/workspaceExport';
import { TENANT_OWNER_DOCUMENT_TARGET_TYPES, linkedEntityType } from '@alga-psa/jobs/lib/migrations/apply/documentTargetTypes';
import { AMP_BILLING_TABLES, AMP_LINK_TARGETS } from '@alga-psa/migration-spec';

/**
 * Every tenant is seeded with default folders for `contract` and `quote`,
 * entity types AMP has no table for. Carried as a bare native value, each one
 * failed on import with 'Unsupported document folder rule kind' — a package
 * this product produced could not be imported cleanly by the product itself.
 * The namespace is what makes the value readable on both sides.
 */
describe('a folder rule for content AMP does not classify', () => {
  const seeded = ['contract', 'quote', 'invoice'];

  it('is a kind AMP has no entity for', () => {
    for (const kind of seeded) {
      expect(DOCUMENT_TARGET_TYPES, kind).not.toHaveProperty(kind);
    }
  });

  it('reads back the producer’s own entity type from the namespace', () => {
    expect(nativeFolderRuleKind(`${NATIVE_FOLDER_RULE_KIND_PREFIX}contract`)).toBe('contract');
    expect(nativeFolderRuleKind('native:quote')).toBe('quote');
  });

  it('leaves an AMP kind to AMP’s own vocabulary', () => {
    expect(nativeFolderRuleKind('tickets')).toBeNull();
    expect(nativeFolderRuleKind(null)).toBeNull();
    expect(nativeFolderRuleKind('native:')).toBeNull();
  });

  // What the applier resolves: a namespaced kind restores the native value, an
  // AMP entity name maps back to its native kind, anything else is refused.
  it('round-trips every seeded commercial folder through the importer’s resolution', () => {
    for (const kind of seeded) {
      expect(folderRuleEntityType(`${NATIVE_FOLDER_RULE_KIND_PREFIX}${kind}`), kind).toBe(kind);
    }
    expect(folderRuleEntityType('tickets')).toBe('ticket');
    expect(folderRuleEntityType('organizations')).toBe('client');
    expect(folderRuleEntityType('contract')).toBeNull();
    expect(folderRuleEntityType('')).toBeNull();
  });

  // Documents are linked to these records even though folder rules stay namespaced.
  it('links a filed document to the billing record that owns it', () => {
    for (const kind of seeded) {
      const entity = TENANT_OWNER_DOCUMENT_TARGET_TYPES[kind];
      expect(AMP_LINK_TARGETS, kind).toContain(entity);
      expect(AMP_BILLING_TABLES, kind).toContain(entity);
      expect(linkedEntityType(entity), kind).toBe(kind);
    }
  });
});
