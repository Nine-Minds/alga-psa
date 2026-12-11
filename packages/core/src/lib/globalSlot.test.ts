import { describe, expect, it, vi } from 'vitest';
import { globalSlot } from './globalSlot';

describe('globalSlot', () => {
  it('creates the value once, on first access', () => {
    const create = vi.fn(() => new Map<string, number>());
    const slot = globalSlot('alga.test.lazy', create);
    expect(create).not.toHaveBeenCalled();
    expect(slot()).toBe(slot());
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('is shared by separately loaded copies of the module', async () => {
    globalSlot('alga.test.shared', () => new Map<string, string>())().set('a', 'registered');
    vi.resetModules();
    const copy = await import('./globalSlot');
    expect(copy.globalSlot).not.toBe(globalSlot);
    expect(copy.globalSlot('alga.test.shared', () => new Map<string, string>())().get('a')).toBe('registered');
  });

  it('keeps different keys apart', () => {
    expect(globalSlot('alga.test.one', () => ({}))()).not.toBe(globalSlot('alga.test.two', () => ({}))());
  });
});
