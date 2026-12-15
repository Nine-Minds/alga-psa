import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import * as sdk from '@alga-psa/migration-sdk';
import { MigrationStager } from '@alga-psa/jobs/lib/migrations/MigrationStager';
const reached = new Error('staging transaction reached');
vi.mock('@alga-psa/db', () => ({ withTransaction: async () => { throw reached; }, tenantDb: vi.fn() }));
it('stages the local conversion result without repeating validation on the host', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'amp-native-mc3-'));
  try {
    const path = join(directory, 'package.amp');
    sdk.buildSamplePackage(path);
    const validation = sdk.validateAmpPackage(path);
    const spy = vi.spyOn(sdk, 'validateAmpPackage');
    try {
      await expect(new MigrationStager({} as never, 'tenant').stage('job', path, validation)).rejects.toBe(reached);
      expect(spy).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
