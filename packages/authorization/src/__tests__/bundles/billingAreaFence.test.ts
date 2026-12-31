import { describe, expect, it } from 'vitest';
import type { BundleNarrowingRule } from '../../kernel/providers/bundleProvider';
import { isBillingActionAllowedForAreas, permittedBillingAreasForAction } from '../../bundles/billingAreaFence';
import { assertBundleRuleCatalogInput, isConstraintAllowedForResource } from '../../bundles/catalog';

function fence(id: string, action: string, billingAreas: string[]): BundleNarrowingRule {
  return { id, resource: 'billing', action, templateKey: 'own', constraintKey: 'billing_areas', billingAreas };
}

describe('billing area fence', () => {
  it('leaves the RBAC result alone when no billing_areas rule applies', () => {
    const rules: BundleNarrowingRule[] = [
      { id: 'redact', resource: 'billing', action: 'read', templateKey: 'client_portfolio', constraintKey: 'hide_sensitive_fields' },
      { ...fence('ticket-fence', 'read', ['contracts']), resource: 'ticket' },
    ];

    expect(permittedBillingAreasForAction(rules, 'read')).toBeNull();
    expect(isBillingActionAllowedForAreas(rules, 'read', undefined)).toBe(true);
  });

  it('denies untagged checks and admits only the rule areas once a fence applies', () => {
    const rules = [fence('contracts-read', 'read', ['contracts'])];

    expect(isBillingActionAllowedForAreas(rules, 'read', undefined)).toBe(false);
    expect(isBillingActionAllowedForAreas(rules, 'read', [])).toBe(false);
    expect(isBillingActionAllowedForAreas(rules, 'read', ['contracts'])).toBe(true);
    expect(isBillingActionAllowedForAreas(rules, 'read', ['pricing'])).toBe(false);
    expect(isBillingActionAllowedForAreas(rules, 'read', ['pricing', 'contracts'])).toBe(true);
  });

  it('does not narrow actions the fence rules do not name', () => {
    const rules = [fence('contracts-update', 'update', ['contracts'])];

    expect(isBillingActionAllowedForAreas(rules, 'read', undefined)).toBe(true);
    expect(isBillingActionAllowedForAreas(rules, 'create', undefined)).toBe(true);
  });

  it('intersects the areas of every matching rule', () => {
    const rules = [
      fence('both', 'read', ['contracts', 'pricing']),
      fence('contracts-only', 'read', ['contracts']),
    ];

    expect(permittedBillingAreasForAction(rules, 'read')).toEqual(['contracts']);
    expect(isBillingActionAllowedForAreas(rules, 'read', ['pricing'])).toBe(false);
  });

  it('applies an update fence to delete unless a delete fence exists', () => {
    const updateOnly = [fence('update', 'update', ['pricing'])];
    expect(isBillingActionAllowedForAreas(updateOnly, 'delete', ['pricing'])).toBe(true);
    expect(isBillingActionAllowedForAreas(updateOnly, 'delete', ['contracts'])).toBe(false);

    const withDelete = [...updateOnly, fence('delete', 'delete', ['contracts'])];
    expect(isBillingActionAllowedForAreas(withDelete, 'delete', ['contracts'])).toBe(true);
    expect(isBillingActionAllowedForAreas(withDelete, 'delete', ['pricing'])).toBe(false);
  });

  it('keeps an aliased fence when an exact non-fence rule exists for the action', () => {
    const rules: BundleNarrowingRule[] = [
      fence('update', 'update', ['contracts']),
      { id: 'delete-scope', resource: 'billing', action: 'delete', templateKey: 'client_portfolio' },
    ];

    expect(isBillingActionAllowedForAreas(rules, 'delete', undefined)).toBe(false);
    expect(isBillingActionAllowedForAreas(rules, 'delete', ['contracts'])).toBe(true);
  });
});

describe('billing_areas catalog validation', () => {
  it('limits the constraint to the billing resource', () => {
    expect(isConstraintAllowedForResource('billing_areas', 'billing')).toBe(true);
    expect(isConstraintAllowedForResource('billing_areas', 'ticket')).toBe(false);
    expect(isConstraintAllowedForResource('hide_sensitive_fields', 'ticket')).toBe(true);
    expect(() =>
      assertBundleRuleCatalogInput({
        templateKey: 'own',
        constraintKey: 'billing_areas',
        resourceType: 'ticket',
        config: { billingAreas: ['contracts'] },
      })
    ).toThrow('does not apply to resource type ticket');
  });

  it('requires at least one known area', () => {
    const base = { templateKey: 'own', constraintKey: 'billing_areas', resourceType: 'billing' };

    expect(() => assertBundleRuleCatalogInput({ ...base, config: {} })).toThrow('at least one billing area');
    expect(() => assertBundleRuleCatalogInput({ ...base, config: { billingAreas: [' '] } })).toThrow(
      'at least one billing area'
    );
    expect(() => assertBundleRuleCatalogInput({ ...base, config: { billingAreas: ['invoices'] } })).toThrow(
      'Unsupported billing area: invoices'
    );
    expect(() =>
      assertBundleRuleCatalogInput({ ...base, config: { billingAreas: ['contracts', 'pricing'] } })
    ).not.toThrow();
  });
});
