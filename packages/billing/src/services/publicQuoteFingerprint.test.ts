import { describe, expect, it } from 'vitest';


import { fingerprintPublicQuoteView } from './publicQuoteView';

const mk = (over: Record<string, unknown> = {}, loc = '1 Main St') => ({
  quote: { title: 'T', valid_until: new Date('2030-01-01T00:00:00Z'), quote_date: new Date('2026-01-01T00:00:00Z'), status: 'sent', ...over },
  items: [{ publicRef: 'item-0', locationRef: 'location-0', description: 'A', display_order: 0 }, { publicRef: 'item-1', locationRef: 'location-1', description: 'B', display_order: 1 }],
  locations: [{ publicRef: 'location-0', address_line1: loc }, { publicRef: 'location-1', address_line1: 'x' }],
}) as any;

describe('fingerprintPublicQuoteView', () => {
  it('differs when only a Date field differs', () => {
    expect(fingerprintPublicQuoteView(mk())).not.toBe(
      fingerprintPublicQuoteView(mk({ valid_until: new Date('2030-01-02T00:00:00Z') })),
    );
    expect(fingerprintPublicQuoteView(mk())).not.toBe(
      fingerprintPublicQuoteView(mk({ quote_date: new Date('2026-01-03T00:00:00Z') })),
    );
  });

  it('is equal for equal Dates in different instances and different key order', () => {
    const a = mk();
    const b = {
      locations: [...a.locations].reverse().map((l: any) => ({ address_line1: l.address_line1, publicRef: l.publicRef })),
      items: [...a.items].reverse().map((i: any) => ({ display_order: i.display_order, description: i.description, locationRef: i.locationRef, publicRef: i.publicRef })),
      quote: Object.fromEntries(Object.entries({ ...a.quote, valid_until: new Date('2030-01-01T00:00:00Z') }).reverse()),
    };
    expect(fingerprintPublicQuoteView(b as any)).toBe(fingerprintPublicQuoteView(a));
  });

  it('differs when only a location address differs', () => {
    expect(fingerprintPublicQuoteView(mk())).not.toBe(fingerprintPublicQuoteView(mk({}, '2 Other St')));
  });

  it('refuses non-plain objects instead of hashing them as {}', () => {
    expect(() => fingerprintPublicQuoteView(mk({ weird: new Map([[1, 2]]) }))).toThrow(/non-plain/);
  });

  it('counts pictures only when a line has one', () => {
    const plain = fingerprintPublicQuoteView(mk());
    expect(fingerprintPublicQuoteView(mk(), new Map())).toBe(plain);
    const pictured = fingerprintPublicQuoteView(mk(), new Map([['item-0', 'file-1']]));
    expect(pictured).not.toBe(plain);
    expect(fingerprintPublicQuoteView(mk(), new Map([['item-0', 'file-2']]))).not.toBe(pictured);
  });

  it('gives a quote without pictures the hash it had before pictures existed', () => {
    // Computed with the function as it was; signatures already collected are bound to it.
    expect(fingerprintPublicQuoteView(mk())).toBe('e8ee8e0b851533f23622d744dcb4ede7b8ac1aa355eeb2ed35d055d521a666f1');
  });
});
