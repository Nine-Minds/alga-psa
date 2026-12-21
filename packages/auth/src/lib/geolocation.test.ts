import { afterEach, describe, expect, it, vi } from 'vitest';
import { getLocationFromIp, isNonPublicIp } from './geolocation';

describe('geolocation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('classifies loopback, Docker/RFC1918, CGNAT, link-local, and ULA addresses as non-public', () => {
    for (const ip of [
      '',
      'unknown',
      '127.0.0.1',
      '::1',
      '::ffff:127.0.0.1',
      '10.0.0.5',
      '172.19.0.1',
      '::ffff:172.19.0.1',
      '192.168.1.42',
      '169.254.169.254',
      '100.64.0.1',
      'fd00::1',
      'fe80::1%eth0',
    ]) {
      expect(isNonPublicIp(ip)).toBe(true);
    }

    expect(isNonPublicIp('203.0.113.42')).toBe(false);
    expect(isNonPublicIp('8.8.8.8')).toBe(false);
  });

  it('skips external network lookups for non-public container and loopback IPs', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(getLocationFromIp('172.19.0.1')).resolves.toBeNull();
    await expect(getLocationFromIp('::ffff:127.0.0.1')).resolves.toBeNull();
    await expect(getLocationFromIp('192.168.1.25')).resolves.toBeNull();
    await expect(getLocationFromIp('10.244.0.8')).resolves.toBeNull();
    await expect(getLocationFromIp('fe80::1%eth0')).resolves.toBeNull();

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('bounds public IP geolocation lookups with an abort signal and fails open on abort', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({
      json: async () => ({
        status: 'success',
        city: 'Seattle',
        country: 'United States',
        countryCode: 'US',
        timezone: 'America/Los_Angeles',
        lat: 47.6062,
        lon: -122.3321,
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const location = await getLocationFromIp('203.0.113.42');
    expect(location).toEqual({
      city: 'Seattle',
      country: 'United States',
      countryCode: 'US',
      timezone: 'America/Los_Angeles',
      latitude: 47.6062,
      longitude: -122.3321,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'http://ip-api.com/json/203.0.113.42',
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );

    vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockRejectedValueOnce(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    await expect(getLocationFromIp('203.0.113.42')).resolves.toBeNull();
  });
});
