import { describe, expect, it } from 'vitest';
import { ACCEPTANCE_TOKEN_LENGTH } from '@alga-psa/db';
import {
  applyPublicQuoteReviewHeaders,
  isPublicAcceptanceDecisionPath,
  isPublicAcceptancePagePath,
  isPublicAcceptancePath,
  shouldSkipApiKeyAuth,
} from 'server/src/middleware';
import { PUBLIC_ACCEPTANCE_TOKEN_LENGTH } from '../../../lib/acceptance/publicAcceptancePaths';

const token = 'A1_-'.repeat(11).slice(0, 43);

describe('public checkout acceptance paths (S33)', () => {
  it('the matcher token length equals the engine token length', () => {
    expect(PUBLIC_ACCEPTANCE_TOKEN_LENGTH).toBe(ACCEPTANCE_TOKEN_LENGTH);
    expect(token).toHaveLength(ACCEPTANCE_TOKEN_LENGTH);
  });

  it('opens exactly /accept/<token> and /api/accept/<token>/decision', () => {
    expect(isPublicAcceptancePagePath(`/accept/${token}`)).toBe(true);
    expect(isPublicAcceptanceDecisionPath(`/api/accept/${token}/decision`)).toBe(true);
    expect(isPublicAcceptancePath(`/accept/${token}`)).toBe(true);
    expect(shouldSkipApiKeyAuth(`/api/accept/${token}/decision`)).toBe(true);
    // The page is not an /api route: it is not an API-key exemption.
    expect(shouldSkipApiKeyAuth(`/accept/${token}`)).toBe(false);
  });

  it('opens nothing near them', () => {
    const near = [
      `/accept/${token}/`, `/accept/${token}/extra`, `/accept/${token}x`, `/accept/${token.slice(1)}`, `/accept/`, '/accept',
      `/accept//${token}`, `/accepted/${token}`, `/quote/${token}`,
      `/api/accept/${token}`, `/api/accept/${token}/decision/`, `/api/accept/${token}/decisions`,
      `/api/accept/${token}x/decision`, `/api/accept/${token.slice(1)}/decision`, `/api/accept//decision`,
      `/api/accept/${token}/x/decision`,
    ];
    for (const path of near) {
      expect(isPublicAcceptancePath(path), path).toBe(false);
      expect(shouldSkipApiKeyAuth(path), path).toBe(false);
    }
  });

  it('applies no-store, noindex and no-referrer headers', () => {
    const response = applyPublicQuoteReviewHeaders({ headers: new Headers() });
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(response.headers.get('X-Robots-Tag')).toContain('noindex');
    expect(response.headers.get('Cache-Control')).toContain('no-store');
  });
});
