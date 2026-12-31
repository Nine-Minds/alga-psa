/**
 * How a pull's bytes actually leave the process.
 *
 * Two things live here and nowhere else: the address check a pull applies
 * before it connects, and the socket it connects with. Both the HTTP client and
 * the SQL client use them, so an installation's outbound policy — private
 * addresses allowed or not, proxy or no proxy — is one decision rather than two
 * implementations.
 *
 * The address classifier itself is imported from `@alga-psa/core`
 * (`isPublicAddress`): its header already notes two copies of the address
 * ranges in the server tree, and this is explicitly not a fourth.
 */
import dns from 'node:dns';
import net from 'node:net';
import { isIP } from 'node:net';
import {
  UnsafeUrlError,
  isPublicAddress,
  type LookupFn,
  type ResolvedAddress,
  type SafeRequestInit,
  type SafeResponse,
} from '@alga-psa/core/net/safeFetch';
import { Agent, ProxyAgent, request as undiciRequest } from 'undici';
import { PullError, type PullOutboundPolicy, type PullProxySettings } from './framework';

export type { PullOutboundPolicy, PullProxySettings } from './framework';

export interface PullTarget {
  url: URL;
  /** The validated address the connection must use; no second DNS lookup. */
  address: string;
  family: number;
}

const defaultLookup: LookupFn = async (hostname) => {
  const results = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return results.map((result) => ({ address: result.address, family: result.family }));
};

/**
 * Resolve a destination and refuse the addresses a pull may not reach:
 * loopback, RFC1918, CGNAT, link-local (which is also cloud metadata) and
 * everything else `isPublicAddress` rejects. A name that resolves to a private
 * address is refused as firmly as a private literal (FR32).
 */
export async function resolvePullAddress(
  host: string,
  policy: PullOutboundPolicy = {},
  lookup: LookupFn = defaultLookup,
): Promise<ResolvedAddress> {
  const hostname = host.replace(/^\[|\]$/g, '');
  if (!hostname) throw new UnsafeUrlError('No host to connect to');
  const literal = isIP(hostname);
  if (literal) {
    if (!policy.allowPrivateAddresses && !isPublicAddress(hostname)) {
      throw new UnsafeUrlError(`${hostname} is not a publicly routable address`);
    }
    return { address: hostname, family: literal };
  }
  let answers: ResolvedAddress[];
  try {
    answers = await lookup(hostname);
  } catch (error) {
    throw new UnsafeUrlError(`${hostname} could not be resolved: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!answers || answers.length === 0) throw new UnsafeUrlError(`${hostname} resolved to no address`);
  if (!policy.allowPrivateAddresses && answers.some((answer) => !isPublicAddress(answer.address))) {
    throw new UnsafeUrlError(`${hostname} resolves to an address a pull may not connect to`);
  }
  return { address: answers[0].address, family: answers[0].family || isIP(answers[0].address) };
}

/** The same check for one URL, returning what the connection must be pinned to. */
export async function resolvePullTarget(
  rawUrl: string,
  policy: PullOutboundPolicy = {},
  lookup: LookupFn = defaultLookup,
): Promise<PullTarget> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new UnsafeUrlError('Invalid URL');
  }
  if (url.protocol !== 'https:') throw new UnsafeUrlError('HTTPS is required for a pull');
  if (url.username || url.password) throw new UnsafeUrlError('URLs with embedded credentials are not allowed');
  const resolved = await resolvePullAddress(url.hostname, policy, lookup);
  return { url, address: resolved.address, family: resolved.family };
}

export interface PullRequestInit extends SafeRequestInit {
  policy?: PullOutboundPolicy;
}

export type PullRequestFn = (init: PullRequestInit) => Promise<SafeResponse>;

/**
 * One request, with the connection pinned to the address the policy validated,
 * or opened through the configured `CONNECT` proxy. When a proxy is set the
 * product's own address check has already run (above): the proxy refusing a
 * private destination is a second line, not the first.
 */
export const pullOutboundRequest: PullRequestFn = async ({
  url, address, family, signal, method = 'GET', headers, body, policy,
}) => {
  const proxy = policy?.proxy ?? null;
  const dispatcher = proxy
    ? new ProxyAgent({
      uri: proxy.url,
      ...(proxy.username
        ? { token: `Basic ${Buffer.from(`${proxy.username}:${proxy.password ?? ''}`, 'utf8').toString('base64')}` }
        : {}),
    })
    : new Agent({
      connect: {
        // Always connect to the validated address; TLS SNI and certificate
        // verification still use the URL's host name.
        // Same shape as the transport in `@alga-psa/core`: undici's
        // `LookupFunction` has two call signatures and neither narrows here.
        lookup: (_hostname: string, options: any, callback: any) => {
          if (options && options.all) callback(null, [{ address, family }]);
          else callback(null, address, family);
        },
      },
    });

  const close = () => { void dispatcher.close().catch(() => undefined); };
  try {
    const response = await undiciRequest(url, {
      method,
      dispatcher,
      signal,
      headers: { 'user-agent': 'alga-psa-migration-pull', ...headers },
      body,
    });
    async function* read() {
      try {
        for await (const chunk of response.body) yield chunk as Uint8Array;
      } finally {
        close();
      }
    }
    return {
      status: response.statusCode,
      headers: response.headers,
      body: read(),
      destroy: () => { response.body.destroy(); close(); },
    };
  } catch (error) {
    close();
    throw proxy ? translateProxyFailure(error, proxy) : error;
  }
};

/**
 * A proxy problem is never reported as a source credential problem (FR34f):
 * 407 is the deployment's proxy password, 403 is the proxy refusing the
 * destination, and a dead proxy is a deployment outage.
 */
export function translateProxyFailure(error: unknown, proxy: PullProxySettings): PullError {
  if (error instanceof PullError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const status = /\b(40[0-9]|5[0-9][0-9])\b/.exec(message)?.[1];
  const host = safeProxyHost(proxy.url);
  if (status === '407') {
    return new PullError('pull_proxy_refused',
      `The outbound proxy ${host} refused the deployment's proxy credentials (407)`);
  }
  if (status === '403') {
    return new PullError('pull_proxy_refused',
      `The outbound proxy ${host} refused the destination (403)`);
  }
  if (/ECONNREFUSED|EHOSTUNREACH|ENOTFOUND|ETIMEDOUT|socket hang up|ECONNRESET/i.test(message)) {
    return new PullError('pull_proxy_unavailable',
      `The outbound proxy ${host} could not be reached: ${message}`, { retryable: true });
  }
  return new PullError('pull_proxy_unavailable', `The outbound proxy ${host} failed: ${message}`, { retryable: true });
}

/** The proxy's host and port; its credentials never travel in a message. */
export function safeProxyHost(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.hostname}:${parsed.port || (parsed.protocol === 'https:' ? '443' : '80')}`;
  } catch {
    return 'the configured proxy';
  }
}

/**
 * Ask an endpoint outside the deployment what address this process's traffic
 * appears to come from (FR34).
 *
 * A pod cannot see its own NAT address from the inside, and a request to our
 * own hosted site would hairpin inside the cluster and report the wrong thing —
 * which is why the endpoint is a deployment setting rather than a constant. The
 * lookup is held to the same outbound policy as a pull, including the proxy:
 * the address that matters is the one a *pull* would leave from, so it must be
 * measured the way a pull travels.
 */
export async function lookupOutboundAddress(
  echoUrl: string,
  policy: PullOutboundPolicy = {},
  deps: { request?: PullRequestFn; lookup?: LookupFn; timeoutMs?: number } = {},
): Promise<string | null> {
  const request = deps.request ?? pullOutboundRequest;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? 10_000);
  timer.unref?.();
  try {
    const target = await resolvePullTarget(echoUrl, policy, deps.lookup);
    const response = await request({
      ...target,
      signal: controller.signal,
      method: 'GET',
      headers: { accept: 'text/plain, application/json' },
      policy,
    });
    if (response.status < 200 || response.status >= 300) {
      response.destroy?.();
      return null;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of response.body) {
      total += chunk.byteLength;
      // An echo endpoint answers with an address. Anything larger is not one.
      if (total > 4096) {
        response.destroy?.();
        return null;
      }
      chunks.push(Buffer.from(chunk));
    }
    return firstAddressIn(Buffer.concat(chunks).toString('utf8'));
  } catch {
    // A deployment whose echo endpoint is unreachable shows no address rather
    // than a wrong one; the dialog says so plainly.
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** The first IP address in a plain-text or JSON answer, or null. */
export function firstAddressIn(body: string): string | null {
  const text = body.trim();
  if (isIP(text)) return text;
  const match = /\b(?:\d{1,3}\.){3}\d{1,3}\b|\b(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}\b/i.exec(text);
  return match && isIP(match[0]) ? match[0] : null;
}

/**
 * A `CONNECT` tunnel for a protocol undici cannot speak: the SQL driver is
 * handed the socket and negotiates TLS inside it (FR34e). The tunnel request
 * itself is plain text inside the deployment, which is why the proxy password
 * is a deployment secret and the customer's credential travels only inside the
 * TLS the driver negotiates.
 */
export async function openProxyTunnel(
  proxy: PullProxySettings,
  destinationHost: string,
  destinationPort: number,
  timeoutMs: number,
): Promise<net.Socket> {
  const parsed = new URL(proxy.url);
  const socket = net.connect({
    host: parsed.hostname,
    port: Number(parsed.port || 3128),
  });
  socket.setTimeout(timeoutMs);

  return new Promise<net.Socket>((resolve, reject) => {
    const fail = (error: unknown) => {
      socket.destroy();
      reject(translateProxyFailure(error, proxy));
    };
    socket.once('error', fail);
    socket.once('timeout', () => fail(new Error('ETIMEDOUT waiting for the proxy')));
    socket.once('connect', () => {
      const credentials = proxy.username
        ? `Proxy-Authorization: Basic ${Buffer.from(`${proxy.username}:${proxy.password ?? ''}`, 'utf8').toString('base64')}\r\n`
        : '';
      socket.write(
        `CONNECT ${destinationHost}:${destinationPort} HTTP/1.1\r\n`
        + `Host: ${destinationHost}:${destinationPort}\r\n`
        + credentials
        + '\r\n',
      );
    });

    let banner = '';
    const onData = (chunk: Buffer) => {
      banner += chunk.toString('latin1');
      const end = banner.indexOf('\r\n\r\n');
      if (end === -1) {
        if (banner.length > 8192) fail(new Error('The proxy sent an oversized response to CONNECT'));
        return;
      }
      socket.removeListener('data', onData);
      socket.removeListener('error', fail);
      const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(banner)?.[1] ?? 0);
      if (status !== 200) {
        fail(new Error(`The proxy answered ${status || 'an unreadable status'} to CONNECT`));
        return;
      }
      socket.setTimeout(0);
      // Anything after the blank line belongs to the tunnelled protocol; the
      // proxy is not supposed to send it before the first write, and a driver
      // handed a socket with unread bytes would lose them.
      const remainder = banner.slice(end + 4);
      if (remainder.length > 0) socket.unshift(Buffer.from(remainder, 'latin1'));
      resolve(socket);
    };
    socket.on('data', onData);
  });
}
