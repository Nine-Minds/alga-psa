import { getDomain } from 'tldts';

export function isIsolatedExtensionHost(extensionHost: string, applicationHost: string): boolean {
  const domain = (host: string) => {
    const normalized = host.toLowerCase().replace(/\.$/, '');
    return getDomain(normalized, { allowPrivateDomains: true }) ?? normalized;
  };
  return domain(extensionHost) !== domain(applicationHost);
}
