import { describe, expect, it } from 'vitest';
import { REPORT_CATALOG, REPORT_IDS } from '@alga-psa/reporting/catalog';
import { REPORT_MODULES, reportModuleFor } from './reportModules';

/**
 * Every catalogued report is mounted in the hub.
 *
 * That is the promise the hub makes: a reader who opens Reports gets the report, not a button that
 * takes them somewhere else. An entry added without a module would render the chunk-failed fallback
 * instead — which is exactly the "unexpected navigation away" this card set out to remove — so the
 * two lists have to agree, both ways.
 */
describe('report modules', () => {
  it('mounts every report in the catalog', () => {
    for (const entry of REPORT_CATALOG) {
      expect(reportModuleFor(entry.id), entry.id).toBeTruthy();
    }
  });

  it('has no module for a report that is not in the catalog', () => {
    const catalogued = new Set<string>(REPORT_IDS);
    for (const id of Object.keys(REPORT_MODULES)) {
      expect(catalogued.has(id), id).toBe(true);
    }
  });
});
