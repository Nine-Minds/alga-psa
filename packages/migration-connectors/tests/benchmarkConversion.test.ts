import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  INCIDENT_PROFILE,
  generateConnectWiseExport,
  main,
  type StageMeasurement,
} from '../scripts/benchmarkConversion';

const CONNECTWISE_FILES = [
  'companies.csv', 'sites.csv', 'contacts.csv',
  'service_tickets.csv', 'ticket_notes.csv', 'configurations.csv',
];

describe('conversion benchmark', () => {
  it('generates the six documented ConnectWise files at the requested row counts', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'amp-benchmark-generate-'));
    try {
      await generateConnectWiseExport(directory, { ...INCIDENT_PROFILE, tickets: 7, notes: 9, companies: 2, sites: 2, contacts: 3, configurations: 2 });
      expect((await readdir(directory)).sort()).toEqual([...CONNECTWISE_FILES].sort());
      for (const name of CONNECTWISE_FILES) {
        expect((await stat(join(directory, name))).size).toBeGreaterThan(0);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('runs a small generated set end to end and reports a measurement per stage', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'amp-benchmark-smoke-'));
    let measurements: StageMeasurement[];
    try {
      measurements = await main([
        '--dir', directory, '--json', '--keep',
        '--companies', '3', '--sites', '3', '--contacts', '4',
        '--tickets', '6', '--notes', '8', '--configurations', '3',
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }

    expect(measurements.map((item) => item.stage)).toEqual([
      'generate', 'convert-inline', 'convert-worker', 'convert-stream', 'validate', 'stage-read',
    ]);
    for (const measurement of measurements) {
      // Every stage carries the three numbers the thresholds are derived from.
      expect(measurement.wallMs).toBeGreaterThanOrEqual(0);
      expect(measurement.loopDelayMaxMs).toBeGreaterThanOrEqual(0);
      expect(measurement.peakRssMb).toBeGreaterThan(0);
      expect(measurement.heapUsedMb).toBeGreaterThan(0);
    }
    // Streaming conversion is the one stage allowed to report itself missing
    // until it exists; nothing else may fail in a smoke run.
    const failed = measurements.filter((item) => item.status.startsWith('failed'));
    expect(failed.map((item) => `${item.stage}: ${item.status}`)).toEqual([]);
    expect(measurements.find((item) => item.stage === 'convert-inline')?.status).toMatch(/^ok /);
    expect(measurements.find((item) => item.stage === 'validate')?.status).toMatch(/^ok /);
  }, 180_000);
});
