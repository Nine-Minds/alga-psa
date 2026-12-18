import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getLocationFromIp } from './geolocation';

const jsonResponse = (body: unknown, status = 200) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;

describe('getLocationFromIp', () => {
  const fetchMock = vi.fn();
  const originalEnv = { ...process.env };

  beforeEach(() => {
    delete process.env.IP2LOCATION_API_KEY;
    delete process.env.IPINFO_API_TOKEN;
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    process.env = { ...originalEnv };
  });

  it('skips unknown and loopback addresses', async () => {
    expect(await getLocationFromIp('unknown')).toBeNull();
    expect(await getLocationFromIp('127.0.0.1')).toBeNull();
    expect(await getLocationFromIp('::1')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('uses ip2location.io when IP2LOCATION_API_KEY is set', async () => {
    process.env.IP2LOCATION_API_KEY = 'test-key';
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        ip: '8.8.8.8',
        country_code: 'US',
        country_name: 'United States of America',
        region_name: 'California',
        city_name: 'Mountain View',
        latitude: 37.38605,
        longitude: -122.08385,
        time_zone: '-08:00',
      })
    );

    expect(await getLocationFromIp('8.8.8.8')).toEqual({
      city: 'Mountain View',
      country: 'United States of America',
      countryCode: 'US',
      timezone: '-08:00',
      latitude: 37.38605,
      longitude: -122.08385,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.ip2location.io/?key=test-key&ip=8.8.8.8&format=json');
  });

  it('falls back to the next provider when ip2location.io returns an error', async () => {
    process.env.IP2LOCATION_API_KEY = 'bad-key';
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ error: { error_code: 10000, error_message: 'Invalid API key.' } }, 401))
      .mockResolvedValueOnce(
        jsonResponse({ status: 'success', city: 'Ashburn', country: 'United States', countryCode: 'US', timezone: 'America/New_York', lat: 39.03, lon: -77.5 })
      );

    const location = await getLocationFromIp('8.8.4.4');
    expect(location?.countryCode).toBe('US');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1][0])).toContain('ip-api.com');
  });

  it('does not call ip2location.io without a key', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: 'fail' }));

    expect(await getLocationFromIp('8.8.8.8')).toBeNull();
    expect(String(fetchMock.mock.calls[0][0])).toContain('ip-api.com');
  });
});
