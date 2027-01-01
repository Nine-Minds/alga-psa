import { spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AmpPackageBuilder, sampleManifest } from '@alga-psa/migration-sdk';
import { expect, it } from 'vitest';

it.each([['validate'], ['package', 'check']])(
  '%s reports all findings while retaining only the diagnostic sample',
  (...command) => {
    const directory = mkdtempSync(join(tmpdir(), 'amp-cli-diagnostics-mc3-'));
    try {
      const packagePath = join(directory, 'invalid.amp');
      new AmpPackageBuilder(packagePath).write(sampleManifest(), {
        organizations: Array.from({ length: 600 }, (_, index) => ({
          package_record_id: `org-${index}`, source_record_id: String(index),
          external_identifier_namespace: 'counts', name: '',
        })),
      });
      // Capture to a file: the CLI exits immediately after writing stdout,
      // which can truncate a large JSON result when stdout is a pipe.
      const outputPath = join(directory, 'result.json');
      const stdout = openSync(outputPath, 'w');
      try {
        const result = spawnSync(process.execPath, [
          fileURLToPath(new URL('../bin/alga-migrate.mjs', import.meta.url)),
          ...command, packagePath,
        ], { encoding: 'utf8', stdio: ['ignore', stdout, 'pipe'] });
        expect(result.status, result.stderr).toBe(2);
      } finally {
        closeSync(stdout);
      }
      const output = JSON.parse(readFileSync(outputPath, 'utf8'));
      expect(output.valid).toBe(false);
      expect(output.diagnosticCount).toBe(600);
      expect(output.diagnostics).toHaveLength(500);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
