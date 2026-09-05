import { describe, expect, it } from 'vitest';
import {
  ACCEPTANCE_CONFIRMATION_WORD,
  CURRENT_MASTER_TERMS,
  isAcceptableTypedConfirmation,
  isScrollEvidenceAcceptable,
  isCurrentTermsScrollEvidence,
  resolveScrollCompletion,
} from './agreement-terms';

describe('agreement-terms policy', () => {
  describe('typed confirmation', () => {
    it('accepts only the literal confirmation word once trimmed and lowercased', () => {
      expect(ACCEPTANCE_CONFIRMATION_WORD).toBe('yes');
      for (const value of ['yes', 'Yes', 'YES', ' yes', 'yes ', '  Yes  ']) {
        expect(isAcceptableTypedConfirmation(value)).toBe(true);
      }
    });

    it('rejects anything other than the confirmation word', () => {
      for (const value of ['no', 'yess', 'ye', 'y e s', 'yes please', 'YES!', '']) {
        expect(isAcceptableTypedConfirmation(value)).toBe(false);
      }
      expect(isAcceptableTypedConfirmation(undefined)).toBe(false);
      expect(isAcceptableTypedConfirmation(null)).toBe(false);
      expect(isAcceptableTypedConfirmation(1)).toBe(false);
    });
  });

  describe('current agreement identity', () => {
    it('exposes a stable id/version/content hash to stamp acceptances', () => {
      expect(CURRENT_MASTER_TERMS.agreementId).toBe('nine-minds-master-terms');
      expect(CURRENT_MASTER_TERMS.version).toBe('2026-04-22');
      expect(CURRENT_MASTER_TERMS.contentHash).toMatch(/^[a-f0-9]{64}$/);
    });
  });

  describe('resolveScrollCompletion', () => {
    it('treats content that fits without scrolling as read', () => {
      expect(
        resolveScrollCompletion({ scrollTop: 0, scrollHeight: 200, viewportHeight: 400 })
      ).toBe('fits-without-scroll');
      expect(
        resolveScrollCompletion({ scrollTop: 0, scrollHeight: 400, viewportHeight: 400 })
      ).toBe('fits-without-scroll');
    });

    it('requires reaching the bottom when content overflows', () => {
      expect(
        resolveScrollCompletion({ scrollTop: 0, scrollHeight: 5000, viewportHeight: 300 })
      ).toBeNull();
      expect(
        resolveScrollCompletion({ scrollTop: 1000, scrollHeight: 5000, viewportHeight: 300 })
      ).toBeNull();
    });

    it('counts a scroll to (near) the end as read', () => {
      expect(
        resolveScrollCompletion({ scrollTop: 4700, scrollHeight: 5000, viewportHeight: 300 })
      ).toBe('scrolled');
      // Within the sub-pixel tolerance.
      expect(
        resolveScrollCompletion({ scrollTop: 4696, scrollHeight: 5000, viewportHeight: 300 })
      ).toBe('scrolled');
      // Just past the tolerance stays incomplete.
      expect(
        resolveScrollCompletion({ scrollTop: 4690, scrollHeight: 5000, viewportHeight: 300 })
      ).toBeNull();
    });

    it('returns null when metrics are not yet measurable', () => {
      expect(
        resolveScrollCompletion({ scrollTop: 0, scrollHeight: 0, viewportHeight: 0 })
      ).toBeNull();
      expect(
        resolveScrollCompletion({ scrollTop: NaN, scrollHeight: 5000, viewportHeight: 300 })
      ).toBeNull();
    });

    it('never lets a caller-supplied tolerance widen the gate below the real end', () => {
      // Oversized tolerance must not count a reader at the top as done.
      expect(
        resolveScrollCompletion({ scrollTop: 0, scrollHeight: 5000, viewportHeight: 300, tolerancePx: 1e9 })
      ).toBeNull();
      expect(
        resolveScrollCompletion({ scrollTop: 1000, scrollHeight: 5000, viewportHeight: 300, tolerancePx: 1e9 })
      ).toBeNull();
      // Impossible overscroll stays rejected regardless of tolerance.
      expect(
        resolveScrollCompletion({ scrollTop: 9000, scrollHeight: 5000, viewportHeight: 300, tolerancePx: 1e9 })
      ).toBeNull();
    });

    it('still honors a stricter-than-default caller tolerance', () => {
      expect(
        resolveScrollCompletion({ scrollTop: 4700, scrollHeight: 5000, viewportHeight: 300, tolerancePx: 0 })
      ).toBe('scrolled');
      expect(
        resolveScrollCompletion({ scrollTop: 4699, scrollHeight: 5000, viewportHeight: 300, tolerancePx: 0 })
      ).toBeNull();
    });
  });

  describe('scroll evidence shape', () => {
    it('accepts well-formed evidence from both completion methods', () => {
      expect(
        isScrollEvidenceAcceptable({
          ...CURRENT_MASTER_TERMS,
          method: 'scrolled',
          reachedEnd: true,
          viewportHeight: 300,
          scrollHeight: 5000,
          scrollTop: 4700,
          recordedAt: '2026-09-04T00:00:00.000Z',
        })
      ).toBe(true);
      expect(
        isScrollEvidenceAcceptable({
          ...CURRENT_MASTER_TERMS,
          method: 'fits-without-scroll',
          reachedEnd: true,
          viewportHeight: 400,
          scrollHeight: 200,
          scrollTop: 0,
          recordedAt: '2026-09-04T00:00:00.000Z',
        })
      ).toBe(true);
    });

    it('rejects evidence that does not certify completion or is malformed', () => {
      const base = {
        ...CURRENT_MASTER_TERMS,
        method: 'scrolled',
        reachedEnd: true,
        viewportHeight: 300,
        scrollHeight: 5000,
        scrollTop: 4700,
        recordedAt: '2026-09-04T00:00:00.000Z',
      };
      expect(isScrollEvidenceAcceptable({ ...base, reachedEnd: false })).toBe(false);
      expect(isScrollEvidenceAcceptable({ ...base, method: 'typed' })).toBe(false);
      expect(isScrollEvidenceAcceptable({ ...base, viewportHeight: -1 })).toBe(false);
      expect(isScrollEvidenceAcceptable({ ...base, scrollTop: Number.NaN })).toBe(false);
      expect(isScrollEvidenceAcceptable({ ...base, recordedAt: '' })).toBe(false);
      expect(isScrollEvidenceAcceptable(null)).toBe(false);
      expect(isScrollEvidenceAcceptable('scrolled')).toBe(false);
      expect(isScrollEvidenceAcceptable({})).toBe(false);
    });
  });
});

describe('current terms completion evidence', () => {
  const evidence = {
    ...CURRENT_MASTER_TERMS, method: 'scrolled', reachedEnd: true,
    viewportHeight: 300, scrollHeight: 5000, scrollTop: 4700,
    recordedAt: '2026-09-04T12:00:00.000Z',
  };
  it.each([
    { viewportHeight: 0, scrollHeight: 0, scrollTop: 0 },
    { scrollTop: 0 }, { scrollTop: 4695 }, { scrollTop: -1 }, { scrollTop: 9000 },
    { scrollTop: 4695, tolerancePx: 100000 }, { scrollTop: 0, tolerancePx: 100000 },
    { method: 'fits-without-scroll' },
    { method: 'scrolled', viewportHeight: 5000, scrollTop: 0 },
    { recordedAt: 'not-a-date' }, { agreementId: 'other' },
    { version: 'old' }, { contentHash: 'a'.repeat(64) }, { version: undefined },
  ])('rejects invalid or stale evidence %j', (overrides) => {
    expect(isCurrentTermsScrollEvidence({ ...evidence, ...overrides })).toBe(false);
  });
  it('accepts current terms at the tolerance boundary and content that fits', () => {
    expect(isCurrentTermsScrollEvidence({ ...evidence, scrollTop: 4696 })).toBe(true);
    expect(isCurrentTermsScrollEvidence({ ...evidence, method: 'fits-without-scroll',
      viewportHeight: 5000, scrollTop: 0 })).toBe(true);
  });
});
