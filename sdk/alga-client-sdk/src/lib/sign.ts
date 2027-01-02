/**
 * Detached Ed25519 signatures for extension bundles.
 *
 * The signed message and file format must match the server verifier in
 * ee/server/src/lib/extensions/bundles/verify.ts.
 */
import { createHash, createPrivateKey, createPublicKey, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

export type SignOptions = {
  /** PEM file holding an Ed25519 private key (PKCS#8). */
  keyPath: string;
  /** Only Ed25519 exists. */
  algorithm?: 'ed25519';
};

export interface SignResult {
  signaturePath: string;
  /** SHA-256 of the SPKI DER public key, as recorded in the signature. */
  keyId: string;
}

export async function sign(
  bundlePathOrOpts: string | (SignOptions & { bundlePath: string }),
  maybeOpts?: SignOptions,
): Promise<SignResult> {
  const opts = typeof bundlePathOrOpts === 'string' ? (maybeOpts as SignOptions) : bundlePathOrOpts;
  const bundlePath = typeof bundlePathOrOpts === 'string' ? bundlePathOrOpts : bundlePathOrOpts.bundlePath;

  const algorithm: string = opts?.algorithm ?? 'ed25519';
  if (algorithm !== 'ed25519') {
    throw new Error(`Unsupported signature algorithm "${algorithm}": only ed25519 is supported`);
  }
  if (!opts?.keyPath) throw new Error('keyPath is required (an Ed25519 private key in PEM format)');

  const bundle = resolve(bundlePath);
  let st: ReturnType<typeof statSync>;
  try { st = statSync(bundle); } catch { throw new Error(`Bundle not found: ${bundle}`); }
  if (!st.isFile()) throw new Error(`Bundle is not a file: ${bundle}`);

  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey(readFileSync(resolve(opts.keyPath)));
  } catch {
    // The underlying error is withheld so key material can never reach logs.
    throw new Error(`Could not read a PEM private key from ${opts.keyPath}`);
  }
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('The private key is not an Ed25519 key');

  const digest = createHash('sha256').update(readFileSync(bundle)).digest('hex');
  const message = Buffer.from(`alga-extension-bundle:v1\nsha256:${digest}\n`, 'utf8');
  const keyId = createHash('sha256')
    .update(createPublicKey(privateKey).export({ type: 'spki', format: 'der' }))
    .digest('hex');
  const signature = {
    v: 1,
    alg: 'ed25519',
    keyId,
    sig: cryptoSign(null, message, privateKey).toString('base64'),
  };

  const signaturePath = `${bundle}.SIGNATURE`;
  writeFileSync(signaturePath, `${JSON.stringify(signature)}\n`, { encoding: 'utf8', flag: 'w' });
  return { signaturePath, keyId };
}
