import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  evaluateCoManagedSeatContactAuthorityGuards,
  listCoManagedSeatContactAuthorityGuards,
  registerCoManagedSeatContactAuthorityGuard,
  unregisterCoManagedSeatContactAuthorityGuard,
} from '@alga-psa/co-managed/seatInvitationContactAuthority';
import {
  CoManagedSeatContactAuthorityRegistrationError,
  ENTRA_CO_MANAGED_CONTACT_AUTHORITY_GUARD_NAME,
  registerEntraCoManagedContactAuthorityAtBoot,
} from '@/lib/co-managed/entraContactAuthorityBoot';

const sampleContext = {
  sponsorTenant: '11111111-1111-4111-8111-111111111111',
  arrangementId: '22222222-2222-4222-8222-222222222222',
  clientId: '33333333-3333-4333-8333-333333333333',
  contactId: '44444444-4444-4444-8444-444444444444',
  email: 'tech@example.test',
};

describe('Entra co-managed contact-authority boot registration (fail-closed)', () => {
  afterEach(() => {
    unregisterCoManagedSeatContactAuthorityGuard(ENTRA_CO_MANAGED_CONTACT_AUTHORITY_GUARD_NAME);
  });

  it('leaves the guard registry empty when the CE stub import succeeds without error', async () => {
    const logError = vi.fn();
    const result = await registerEntraCoManagedContactAuthorityAtBoot({ logError });

    expect(result).toEqual({ registered: true, failClosed: false });
    expect(logError).not.toHaveBeenCalled();
    expect(listCoManagedSeatContactAuthorityGuards()).toEqual([]);
    await expect(
      evaluateCoManagedSeatContactAuthorityGuards({} as any, sampleContext)
    ).resolves.toBe(true);
  });

  it('installs a fail-closed guard when boot registration throws and refuses admission until a real guard is installed', async () => {
    const bootError = new Error('transient module load failure');
    const retryError = new Error('still unavailable');
    const loadRegistration = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(bootError)
      .mockRejectedValueOnce(retryError)
      .mockResolvedValueOnce(undefined); // succeeds on 3rd attempt but fails to install a real guard
    const logError = vi.fn();

    const result = await registerEntraCoManagedContactAuthorityAtBoot({
      loadRegistration,
      logError,
    });

    expect(result).toEqual({ registered: false, failClosed: true, error: bootError });
    expect(logError).toHaveBeenCalledTimes(1);
    expect(listCoManagedSeatContactAuthorityGuards()).toEqual([
      ENTRA_CO_MANAGED_CONTACT_AUTHORITY_GUARD_NAME,
    ]);

    // First evaluation retries loadRegistration -> still throws -> refuses admission (fail-closed)
    await expect(
      evaluateCoManagedSeatContactAuthorityGuards({} as any, sampleContext)
    ).rejects.toBeInstanceOf(CoManagedSeatContactAuthorityRegistrationError);
    expect(loadRegistration).toHaveBeenCalledTimes(2);

    // Second evaluation retries loadRegistration -> resolves without installing replacement guard -> still fails closed!
    await expect(
      evaluateCoManagedSeatContactAuthorityGuards({} as any, sampleContext)
    ).rejects.toMatchObject({
      name: 'CoManagedSeatContactAuthorityRegistrationError',
      code: 'CONTACT_AUTHORITY_GUARD_UNAVAILABLE',
    });
    expect(loadRegistration).toHaveBeenCalledTimes(3);
  });

  it('recovers cleanly when a retry installs a distinct real guard and delegates admission to it', async () => {
    const realGuard = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    const loadRegistration = vi
      .fn()
      .mockRejectedValueOnce(new Error('boot failure'))
      .mockImplementationOnce(async () => {
        registerCoManagedSeatContactAuthorityGuard(
          ENTRA_CO_MANAGED_CONTACT_AUTHORITY_GUARD_NAME,
          realGuard
        );
      });
    const logError = vi.fn();

    const result = await registerEntraCoManagedContactAuthorityAtBoot({
      loadRegistration,
      logError,
    });
    expect(result.failClosed).toBe(true);

    // First admission triggers retry, installs realGuard, and delegates (returns false)
    await expect(
      evaluateCoManagedSeatContactAuthorityGuards({} as any, sampleContext)
    ).resolves.toBe(false);
    expect(loadRegistration).toHaveBeenCalledTimes(2);
    expect(realGuard).toHaveBeenCalledTimes(1);

    // Subsequent admission invokes realGuard directly without calling loadRegistration again
    await expect(
      evaluateCoManagedSeatContactAuthorityGuards({} as any, sampleContext)
    ).resolves.toBe(true);
    expect(loadRegistration).toHaveBeenCalledTimes(2);
    expect(realGuard).toHaveBeenCalledTimes(2);
  });

  it('allows an in-process Entra sync registration to overwrite the fail-closed fallback under the same guard name', async () => {
    const loadRegistration = vi.fn().mockRejectedValue(new Error('boot failure'));
    const logError = vi.fn();

    await registerEntraCoManagedContactAuthorityAtBoot({ loadRegistration, logError });

    const realGuard = vi.fn().mockResolvedValue(false);
    registerCoManagedSeatContactAuthorityGuard(
      ENTRA_CO_MANAGED_CONTACT_AUTHORITY_GUARD_NAME,
      realGuard
    );

    await expect(
      evaluateCoManagedSeatContactAuthorityGuards({} as any, sampleContext)
    ).resolves.toBe(false);
    expect(realGuard).toHaveBeenCalledTimes(1);
    expect(loadRegistration).toHaveBeenCalledTimes(1);
  });

  it('rethrows if installing the fail-closed recovery guard itself fails so instrumentation never boots unguarded', async () => {
    const loadRegistration = vi.fn().mockRejectedValue(new Error('boot failure'));
    const logError = vi.fn();

    await expect(
      registerEntraCoManagedContactAuthorityAtBoot({
        loadRegistration,
        logError,
        guardName: '', // causes registerCoManagedSeatContactAuthorityGuard to throw
      })
    ).rejects.toThrow(/guard name must be non-empty/i);
  });

  it('wires registerEntraCoManagedContactAuthorityAtBoot in both server/src/instrumentation.ts and ee/server/src/instrumentation.ts', () => {
    const repoRoot = path.resolve(process.cwd(), '..');
    const ceInstrumentation = readFileSync(
      path.join(repoRoot, 'server/src/instrumentation.ts'),
      'utf8'
    );
    const eeInstrumentation = readFileSync(
      path.join(repoRoot, 'ee/server/src/instrumentation.ts'),
      'utf8'
    );

    expect(ceInstrumentation).toContain('registerEntraCoManagedContactAuthorityAtBoot');
    expect(ceInstrumentation).toContain('./lib/co-managed/entraContactAuthorityBoot');
    expect(eeInstrumentation).toContain('registerEntraCoManagedContactAuthorityAtBoot');
    expect(eeInstrumentation).toContain('@/lib/co-managed/entraContactAuthorityBoot');
  });
});
