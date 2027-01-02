import { describe, expect, it, vi } from 'vitest';
import { CompositeSecretProvider } from '../CompositeSecretProvider';

const provider = (getAppSecret: () => Promise<string | undefined>) => ({ getAppSecret } as any);
const failing = provider(async () => { throw new Error('store unreachable'); });
const empty = provider(async () => undefined);

describe('strict app secret reads', () => {
  it('propagate a provider failure, so that undefined means absent', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const composite = new CompositeSecretProvider([failing, empty], empty);
    expect(await composite.getAppSecret('name')).toBeUndefined();
    await expect(composite.getAppSecret('name', { strict: true })).rejects.toThrow('store unreachable');
    expect(await new CompositeSecretProvider([empty], empty).getAppSecret('name', { strict: true })).toBeUndefined();
  });
});
