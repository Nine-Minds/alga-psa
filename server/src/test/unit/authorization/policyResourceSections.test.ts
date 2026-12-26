import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BUNDLE_RULE_RESOURCE_TYPES } from '@alga-psa/authorization/bundles/catalog';
import {
  buildResourceSections,
  humanizeResourceType,
} from '../../../../../ee/server/src/components/settings/policy/policyResourceSections';
import en from '../../../../public/locales/en/msp/admin.json';

describe('policy screen resource sections', () => {
  it('has one section per kernel catalog type, in catalog order', () => {
    expect(buildResourceSections(BUNDLE_RULE_RESOURCE_TYPES).map((s) => s.resourceType)).toEqual([...BUNDLE_RULE_RESOURCE_TYPES]);
  });

  it('gives a type registered later a section without a UI change', () => {
    const [section] = buildResourceSections(['purchase_order']);
    expect(section).toMatchObject({ resourceType: 'purchase_order', fallbackLabel: 'Purchase order' });
    expect(humanizeResourceType('time_entry')).toBe('Time entry');
  });

  it('has an English label for every catalog type', () => {
    for (const section of buildResourceSections(BUNDLE_RULE_RESOURCE_TYPES)) {
      const key = section.labelKey.replace('policyManagement.resourceTypes.', '');
      expect((en.policyManagement.resourceTypes as Record<string, string>)[key]).toBeTruthy();
    }
  });
});

describe('policy screen relationship summaries', () => {
  it('uses the same visibility group summary in the policy editor and all admin locales', () => {
    const editor = readFileSync(new URL(
      '../../../../../ee/server/src/components/settings/policy/PolicyManagement.tsx', import.meta.url,
    ), 'utf8');
    expect(editor).toMatch(/same_visibility_group:\s*'policyManagement\.templateSummaries\.sameVisibilityGroup'/);
    expect(editor).toContain('{summarizeRule(rule)}');

    const locales = new URL('../../../../public/locales/', import.meta.url);
    const summary = en.policyManagement.templateSummaries.sameVisibilityGroup;
    expect(summary).toContain('visibility group or reporting tree, including direct and indirect reports');
    for (const locale of readdirSync(locales, { withFileTypes: true }).filter(entry => entry.isDirectory())) {
      const admin = JSON.parse(readFileSync(new URL(`${locale.name}/msp/admin.json`, locales), 'utf8'));
      expect(admin.policyManagement.templateSummaries.sameVisibilityGroup, locale.name).toEqual(expect.any(String));
      if (locale.name !== 'en') expect(admin.policyManagement.templateSummaries.sameVisibilityGroup).not.toBe(summary);
    }
  });
});
