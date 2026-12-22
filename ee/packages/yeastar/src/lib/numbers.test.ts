import { describe, expect, it } from 'vitest';

import { readYeastarNumber } from './numbers';

describe('readYeastarNumber', () => {
  it('T002: a number dialled on the handset is read with the tenant country', () => {
    // A German tenant's own national number: the tenant's numbering plan is
    // the only thing that can read it, and it stays the reading.
    expect(readYeastarNumber('03012345678', 'DE')).toBe('+493012345678');
    expect(readYeastarNumber('030 1234 5678', 'DE')).toBe('+493012345678');
    expect(readYeastarNumber('5551230000', 'US')).toBe('+15551230000');
  });

  it('T002: an explicitly international value keeps its own country', () => {
    expect(readYeastarNumber('+15552468135', 'DE')).toBe('+15552468135');
    // 00 is the international prefix the PBX passes through on some trunks.
    expect(readYeastarNumber('0015552468135', 'DE')).toBe('+15552468135');
  });

  it('T002: the tenant-country reading of bare digits can be confidently wrong', () => {
    // This is why the dial memory exists: libphonenumber reads the digits of a
    // US number as a possible German mobile, so nothing in the number itself
    // tells us the tenant guessed wrong.
    expect(readYeastarNumber('15552468135', 'DE')).toBe('+4915552468135');
    expect(readYeastarNumber('15552468135', 'US')).toBe('+15552468135');
  });

  it('T002: digits the tenant plan cannot read at all are taken as international', () => {
    // A tenant with no default country configured: before the fallback the
    // number was dropped and the call lost to manual attribution.
    expect(readYeastarNumber('15552468135', null)).toBe('+15552468135');
    expect(readYeastarNumber('493012345678', undefined)).toBe('+493012345678');
  });

  it('T002: extensions, service codes and junk stay unreadable', () => {
    expect(readYeastarNumber('1000', 'US')).toBeNull();
    expect(readYeastarNumber('1000', null)).toBeNull();
    expect(readYeastarNumber('*97', 'DE')).toBeNull();
    expect(readYeastarNumber('anonymous', 'DE')).toBeNull();
    expect(readYeastarNumber('', 'DE')).toBeNull();
    expect(readYeastarNumber(null, 'DE')).toBeNull();
  });

  it('T002: a trailing extension is not glued onto the fallback digits', () => {
    expect(readYeastarNumber('15552468135 x12', null)).toBe('+15552468135');
  });
});
