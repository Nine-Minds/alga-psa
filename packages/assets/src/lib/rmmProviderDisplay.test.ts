import { describe, expect, it } from 'vitest';
import { getRmmProviderDisplayName } from './rmmProviderDisplay';

describe('getRmmProviderDisplayName', () => {
  it('renders tacticalrmm as Tactical RMM', () => {
    expect(getRmmProviderDisplayName('tacticalrmm')).toBe('Tactical RMM');
  });

  it('renders xcitium as Xcitium', () => {
    expect(getRmmProviderDisplayName('xcitium')).toBe('Xcitium');
  });

  it('renders action1 as Action1', () => {
    expect(getRmmProviderDisplayName('action1')).toBe('Action1');
  });

  it('renders tanium as Tanium', () => {
    expect(getRmmProviderDisplayName('tanium')).toBe('Tanium');
  });

  it('renders datto as Datto RMM', () => {
    expect(getRmmProviderDisplayName('datto')).toBe('Datto RMM');
  });
});
