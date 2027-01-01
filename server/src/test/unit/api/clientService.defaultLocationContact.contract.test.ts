import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { formatRestLocationAddress } from '../../../lib/api/services/locationAddress';

function readClientServiceSource(): string {
  return fs.readFileSync(path.resolve(__dirname, '../../../lib/api/services/ClientService.ts'), 'utf8');
}

describe('client phone, email and address come from the default location', () => {
  it('getById joins the default location and selects its contact columns', () => {
    const source = readClientServiceSource();
    const getById = source.slice(source.indexOf('async getById('), source.indexOf('async create('));

    expect(getById).toContain('joinDefaultLocation(db, clientQuery);');
    expect(getById).toContain('...defaultLocationContactColumns(trx),');
    expect(getById).toContain('address: formatRestLocationAddress(location_address_parts)');
  });

  it('list selects the same contact columns from its existing default-location join', () => {
    const source = readClientServiceSource();
    const list = source.slice(source.indexOf('async list('), source.indexOf('async getById('));

    expect(list).toContain('joinDefaultLocation(db, dataQuery);');
    expect(list).toContain('...defaultLocationContactColumns(trx),');
    expect(list).toContain('address: formatRestLocationAddress(location_address_parts)');
  });

  it('maps location phone, email and formatted address onto the client response fields', () => {
    const source = readClientServiceSource();
    expect(source).toContain("'cl.phone as phone_no', 'cl.email as email', selectLocationAddressParts(trx)");
  });

  it('keeps the default-location join tenant-scoped and default+active only', () => {
    const source = readClientServiceSource();
    const helper = source.slice(source.indexOf('function joinDefaultLocation('), source.indexOf('function defaultLocationContactColumns('));
    expect(helper).toContain("db.tenantJoinFirstMatching(query, 'client_locations', 'cl', 'c.client_id', 'client_id'");
    expect(helper).toContain("rootTenantColumn: 'c.tenant'");
    expect(helper).toContain('[`${alias}.is_default`]: true');
    expect(helper).toContain('[`${alias}.is_active`]: true');
  });
});

describe('REST client and ticket address formatting', () => {
  const location = {
    address_line1: '2315 W Ayleen St',
    city: 'Tampa',
    postal_code: '33612',
    country_name: 'United States',
  };

  it.each([' ', '\t', '\n', ' \t\n '])('omits blank address lines containing %j', (blank) => {
    expect(formatRestLocationAddress({ ...location, address_line2: blank, address_line3: blank }))
      .toBe('2315 W Ayleen St, Tampa, 33612, United States');
  });

  it('keeps line three in order and preserves REST state and postal separators', () => {
    expect(formatRestLocationAddress({
      ...location,
      address_line2: 'Building A',
      address_line3: ' Suite 4 ',
      state_province: ' FL ',
    })).toBe('2315 W Ayleen St, Building A, Suite 4, Tampa, FL, 33612, United States');
  });

  it('returns null when there is no address to display', () => {
    expect(formatRestLocationAddress(null)).toBeNull();
    expect(formatRestLocationAddress({
      address_line1: ' ',
      address_line2: '\t',
      address_line3: '\n',
      city: '\t ',
      state_province: ' \n',
      postal_code: '',
      country_name: ' \t\n ',
    })).toBeNull();
  });
});
