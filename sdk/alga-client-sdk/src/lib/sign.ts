import { createHash, createPrivateKey, sign as signDetached } from 'node:crypto';
import { createReadStream, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

export type SignOptions = { privateKeyPath: string; algorithm?: 'ed25519' };

export async function sign(bundlePathOrOpts: string | ({ bundlePath: string } & SignOptions), options?: SignOptions) {
  const bundlePath = typeof bundlePathOrOpts === 'string' ? bundlePathOrOpts : bundlePathOrOpts.bundlePath;
  const opts = typeof bundlePathOrOpts === 'string' ? options : bundlePathOrOpts;
  if (!opts?.privateKeyPath) throw new Error('An Ed25519 private key file is required');
  if (opts.algorithm && opts.algorithm !== 'ed25519') throw new Error('Unsupported signature algorithm');
  const privateKey = createPrivateKey(readFileSync(opts.privateKeyPath));
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('An Ed25519 private key is required');

  const hash = createHash('sha256');
  const bundle = resolve(bundlePath);
  for await (const chunk of createReadStream(bundle)) hash.update(chunk);
  const signature = signDetached(null, hash.digest(), privateKey);
  const signaturePath = `${bundle}.SIGNATURE`;
  writeFileSync(signaturePath, `${signature.toString('base64')}\n`, { mode: 0o600 });
  return { signaturePath };
}
