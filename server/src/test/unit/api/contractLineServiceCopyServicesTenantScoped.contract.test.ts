import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

// The REST copy delegates its service rows to the billing repository.
const repositoryPath = resolve(__dirname, '../../../../../packages/billing/src/repositories/contractLineRepository.ts');
const source = readFileSync(repositoryPath, 'utf8');

function sectionBetween(startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);

  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);

  return source.slice(start, end);
}

describe('contract line service copy services tenant-scoped query contract', () => {
  it('uses structural tenant scoping for copy-service source configuration roots', () => {
    const copySection = sectionBetween(
      'async function cloneContractLineServiceRows',
      "The usage state the source configuration bills under becomes the clone's OPENING",
    );

    expect(copySection).toContain("tenantScopedTable(trx, tenant, 'contract_line_service_configuration')");
    expect(copySection).toContain("tenantScopedTable(trx, tenant, 'contract_pricing_schedules')");
    expect(copySection).not.toMatch(/\btrx\s*\(/);
    expect(copySection).not.toMatch(/\btrx\.(?:table|from)\(/);
  });
});
