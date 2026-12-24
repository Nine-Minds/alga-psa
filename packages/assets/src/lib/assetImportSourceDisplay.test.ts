import { describe, expect, it } from 'vitest';
import {
  formatAssetImportSourcesText,
  formatAssetImportSourceText,
  formatImportSourceSystem,
  resolveImportSourceSystem,
} from './assetImportSourceDisplay';

describe('assetImportSourceDisplay', () => {
  it('prefers non-empty source_system and falls back to namespace prefix or full namespace', () => {
    expect(resolveImportSourceSystem('snipe-it', 'other:account')).toBe('snipe-it');
    expect(resolveImportSourceSystem('  connectwise-psa  ', 'ignored:1')).toBe('connectwise-psa');
    expect(resolveImportSourceSystem(null, 'snipe-it:prod-1')).toBe('snipe-it');
    expect(resolveImportSourceSystem('', 'nable-msp-manager:acct')).toBe('nable-msp-manager');
    expect(resolveImportSourceSystem(undefined, 'legacy-inventory')).toBe('legacy-inventory');
    expect(resolveImportSourceSystem(null, ':leading-colon')).toBe(':leading-colon');
    expect(resolveImportSourceSystem(null, '')).toBe('');
  });

  it('formats known machine slugs into human-readable product names and preserves unknown systems', () => {
    expect(formatImportSourceSystem('snipe-it')).toBe('Snipe-IT');
    expect(formatImportSourceSystem('snipeit')).toBe('Snipe-IT');
    expect(formatImportSourceSystem('SNIPE-IT')).toBe('Snipe-IT');
    expect(formatImportSourceSystem('connectwise-psa')).toBe('ConnectWise PSA');
    expect(formatImportSourceSystem('nable-msp-manager')).toBe('N-able MSP Manager');
    expect(formatImportSourceSystem('halopsa')).toBe('HaloPSA');
    expect(formatImportSourceSystem('generic-csv')).toBe('CSV');
    expect(formatImportSourceSystem('alga-psa')).toBe('Alga PSA');
    expect(formatImportSourceSystem(null, 'snipeit:hq')).toBe('Snipe-IT');
    expect(formatImportSourceSystem('custom-cmdb', 'custom-cmdb:1')).toBe('custom-cmdb');
    expect(formatImportSourceSystem(null, 'custom-cmdb:1')).toBe('custom-cmdb');
  });

  it('formats single and multiple import sources for plain-text display', () => {
    expect(
      formatAssetImportSourceText({
        source_system: 'snipe-it',
        source_id: 'SNIPE-1042',
        namespace: 'snipe-it:main',
      })
    ).toBe('Snipe-IT · SNIPE-1042');

    expect(
      formatAssetImportSourcesText([
        { source_system: 'snipe-it', source_id: 'SNIPE-1042', namespace: 'snipe-it:main' },
        { source_system: 'connectwise-psa', source_id: 'CW-77', namespace: 'connectwise-psa:main' },
      ])
    ).toBe('Snipe-IT · SNIPE-1042, ConnectWise PSA · CW-77');

    expect(formatAssetImportSourcesText([])).toBe('');
    expect(formatAssetImportSourcesText(undefined)).toBe('');
  });
});
