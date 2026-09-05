import { describe, expect, it } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createHash } from 'node:crypto';
import {
  MASTER_TERMS_CONTENT_HASH,
  MASTER_TERMS_VERSION,
  MasterTermsBody,
} from './masterTerms';

/**
 * Pins MASTER_TERMS_CONTENT_HASH to the actual rendered body. Any edit to the
 * legal text changes the digest and fails this test, forcing a deliberate
 * version + hash bump (the acceptance stamp must never silently drift from the
 * text that was shown).
 */
describe('Master Terms content hash', () => {
  it('matches the exported content hash (edit the text => bump version + hash)', () => {
    const html = renderToStaticMarkup(React.createElement(MasterTermsBody));
    const text = html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    const digest = createHash('sha256').update(text, 'utf8').digest('hex');
    expect(MASTER_TERMS_CONTENT_HASH).toBe(digest);
    expect(MASTER_TERMS_CONTENT_HASH).toMatch(/^[a-f0-9]{64}$/);
  });

  it('is versioned (version label present on the module)', () => {
    expect(MASTER_TERMS_VERSION).toBe('2026-04-22');
  });
});
