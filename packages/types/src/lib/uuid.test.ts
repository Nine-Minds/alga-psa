import { describe, expect, it } from 'vitest';
import { canonicalUuid } from './uuid';

describe('canonicalUuid', () => {
  it('lower-cases an ID and keeps the null and undefined patch meanings', () => {
    expect(canonicalUuid('9B2E4C1A-0F3D-4E5B-8A6C-7D8E9F0A1B2C')).toBe('9b2e4c1a-0f3d-4e5b-8a6c-7d8e9f0a1b2c');
    expect(canonicalUuid(null)).toBeNull();
    expect(canonicalUuid(undefined)).toBeUndefined();
  });
});
