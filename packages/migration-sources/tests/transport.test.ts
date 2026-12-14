/**
 * The outbound policy both transports share: which addresses a pull may connect
 * to, and how a proxy's own refusal is reported. The address guard is the one
 * control standing between an operator-supplied host name and this deployment's
 * internal network, so it is checked directly rather than through a puller.
 */
import { describe, expect, it } from 'vitest';
import { UnsafeUrlError } from '@alga-psa/core/net/safeFetch';
import { resolvePullAddress, resolvePullTarget, safeProxyHost, translateProxyFailure } from '../src/transport';

const lookupTo = (address: string) => async () => [{ address, family: address.includes(':') ? 6 : 4 }];

describe('pull outbound policy', () => {
  it('refuses loopback, private, link-local and metadata destinations', async () => {
    for (const address of ['127.0.0.1', '10.0.0.5', '192.168.1.10', '172.20.3.4', '169.254.169.254', '100.64.0.1', '::1', 'fd00::1']) {
      await expect(resolvePullAddress(address)).rejects.toBeInstanceOf(UnsafeUrlError);
    }
    expect(await resolvePullAddress('93.184.216.34')).toEqual({ address: '93.184.216.34', family: 4 });
  });

  it('refuses a public name that resolves to a private address, and pins the answer it validated', async () => {
    await expect(resolvePullAddress('db.customer.example', {}, lookupTo('10.1.2.3')))
      .rejects.toThrowError(/may not connect/);
    expect(await resolvePullAddress('db.customer.example', {}, lookupTo('172.217.14.206')))
      .toEqual({ address: '172.217.14.206', family: 4 });
  });

  it('allows a private destination only when the deployment setting is on', async () => {
    await expect(resolvePullAddress('db.internal', {}, lookupTo('10.1.2.3'))).rejects.toBeInstanceOf(UnsafeUrlError);
    expect(await resolvePullAddress('db.internal', { allowPrivateAddresses: true }, lookupTo('10.1.2.3')))
      .toEqual({ address: '10.1.2.3', family: 4 });
  });

  it('requires HTTPS and refuses embedded credentials in a pull URL', async () => {
    await expect(resolvePullTarget('http://api.example.com/odata', {}, lookupTo('93.184.216.34')))
      .rejects.toThrowError(/HTTPS/);
    await expect(resolvePullTarget('https://user:pass@api.example.com/odata', {}, lookupTo('93.184.216.34')))
      .rejects.toThrowError(/embedded credentials/);
    const target = await resolvePullTarget('https://api.example.com/odata', {}, lookupTo('93.184.216.34'));
    expect(target.address).toBe('93.184.216.34');
  });

  it('reports a proxy failure as a proxy failure, never as wrong source credentials', () => {
    const proxy = { url: 'http://pull-egress-proxy:3128', username: 'alga', password: 'proxy-password' };
    expect(translateProxyFailure(new Error('Proxy response (407) !== 200 when HTTP Tunneling'), proxy))
      .toMatchObject({ code: 'pull_proxy_refused' });
    expect(translateProxyFailure(new Error('Proxy response (403) !== 200 when HTTP Tunneling'), proxy))
      .toMatchObject({ code: 'pull_proxy_refused' });
    expect(translateProxyFailure(new Error('connect ECONNREFUSED 10.4.0.9:3128'), proxy))
      .toMatchObject({ code: 'pull_proxy_unavailable', retryable: true });
    // The proxy's own credentials never travel in a message the operator reads.
    const message = translateProxyFailure(new Error('Proxy response (407)'), proxy).message;
    expect(message).toContain('pull-egress-proxy:3128');
    expect(message).not.toContain('proxy-password');
    expect(safeProxyHost('http://pull-egress-proxy:3128')).toBe('pull-egress-proxy:3128');
  });
});
