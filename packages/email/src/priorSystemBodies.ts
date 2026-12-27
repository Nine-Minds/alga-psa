/**
 * The catalogue of system email template bodies the derived-provenance backfill matches old tenant
 * rows against. The data is generated (priorSystemBodies.generated.ts, brotli-compressed; see
 * server/scripts/generate-prior-email-template-bodies.cjs) from the git history of the template
 * modules; this decodes it once, on first use. Server-side only (node:zlib).
 */

import { brotliDecompressSync } from 'node:zlib';
import { PRIOR_SYSTEM_BODIES_COMPRESSED } from './priorSystemBodies.generated';

export interface PriorSystemBody {
  /** "<date> <commit>" of the first commit whose modules rendered this body, or "unreleased". */
  label: string;
  subject: string;
  html_content: string;
  text_content: string;
}

/** template name -> language -> every body it has rendered, newest first. */
export type PriorSystemBodies = Record<string, Record<string, PriorSystemBody[]>>;

let decoded: PriorSystemBodies | null = null;

export function priorSystemBodies(): PriorSystemBodies {
  decoded ??= JSON.parse(brotliDecompressSync(Buffer.from(PRIOR_SYSTEM_BODIES_COMPRESSED, 'base64')).toString('utf8'));
  return decoded!;
}

export function priorSystemBodiesFor(name: string, language: string): readonly PriorSystemBody[] {
  return priorSystemBodies()[name]?.[language] ?? [];
}
