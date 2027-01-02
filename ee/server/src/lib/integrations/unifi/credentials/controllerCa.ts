import { X509Certificate } from 'node:crypto';

/** A single PEM trust anchor, including a self-signed controller certificate. */
export function normalizeControllerCa(value?: string | null): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || Buffer.byteLength(value) > 16 * 1024) {
    throw new Error('Enter one PEM certificate, up to 16 KiB.');
  }
  const pem = value.trim();
  if (!pem) return null;
  if (!/^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END CERTIFICATE-----$/.test(pem)) {
    throw new Error('Enter one certificate in PEM format.');
  }
  try {
    return new X509Certificate(pem).toString().trim();
  } catch {
    throw new Error('The controller certificate is invalid.');
  }
}
