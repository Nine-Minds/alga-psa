import { describe, expect, it } from 'vitest';
import { computeDomain, isDomainUnderRoot } from '@alga-psa/shared/extensions/domain';

const EU_ROOT = 'apps.eu.example.test';

describe('isDomainUnderRoot', () => {
  it('accepts the domains this deployment creates', () => {
    expect(isDomainUnderRoot(computeDomain('tenant-a', 'extension-a', EU_ROOT), EU_ROOT)).toBe(true);
    expect(isDomainUnderRoot(EU_ROOT, EU_ROOT)).toBe(true);
  });

  it.each([
    ['another region', 'a-b.apps.example.test', EU_ROOT],
    ['a lookalike suffix', 'a-b.evilapps.eu.example.test', EU_ROOT],
    ['a root used as a prefix', 'apps.eu.example.test.evil.test', EU_ROOT],
    ['an unset root', 'a-b.apps.eu.example.test', ''],
  ])('refuses %s', (_label, domain, root) => {
    expect(isDomainUnderRoot(domain, root)).toBe(false);
  });
});
