import { describe, expect, it } from 'vitest';

import { vulnerabilityCounts } from './assetSignals';

describe('vulnerabilityCounts', () => {
  it('reads the critical and other counts an RMM wrote into system_info', () => {
    expect(vulnerabilityCounts({ vulnerabilities: { critical: 3, other: 12 } })).toEqual({
      critical: 3,
      other: 12,
    });
  });

  it('keeps a reported zero, so an up-to-date endpoint reads as clean', () => {
    expect(vulnerabilityCounts({ vulnerabilities: { critical: 0, other: 0 } })).toEqual({
      critical: 0,
      other: 0,
    });
  });

  it('defaults the half that is absent rather than dropping the reported one', () => {
    expect(vulnerabilityCounts({ vulnerabilities: { critical: 2 } })).toEqual({ critical: 2, other: 0 });
    expect(vulnerabilityCounts({ vulnerabilities: { other: 5 } })).toEqual({ critical: 0, other: 5 });
  });

  it('accepts numeric strings, because the blob is untyped JSON', () => {
    expect(vulnerabilityCounts({ vulnerabilities: { critical: '4', other: '0' } })).toEqual({
      critical: 4,
      other: 0,
    });
  });

  it('reports nothing when no provider collected counts', () => {
    expect(vulnerabilityCounts(undefined)).toBeNull();
    expect(vulnerabilityCounts(null)).toBeNull();
    expect(vulnerabilityCounts({})).toBeNull();
    expect(vulnerabilityCounts({ vulnerabilities: null })).toBeNull();
  });

  it('refuses a shape it cannot trust instead of showing a wrong zero', () => {
    expect(vulnerabilityCounts({ vulnerabilities: 7 })).toBeNull();
    expect(vulnerabilityCounts({ vulnerabilities: [1, 2] })).toBeNull();
    expect(vulnerabilityCounts({ vulnerabilities: { critical: 'many' } })).toBeNull();
    expect(vulnerabilityCounts({ vulnerabilities: { critical: -1 } })).toBeNull();
    expect(vulnerabilityCounts({ vulnerabilities: { critical: Number.NaN } })).toBeNull();
  });
});
