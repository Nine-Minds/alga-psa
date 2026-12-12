#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EmulatorHost, loadScenarioDir } from '@alga-psa/emulator-host';
import { selectEmulators } from './index';

/**
 * One-command entry point: every default emulator on its default port, the console
 * on 9500, bundled scenarios loaded. Configure through env vars:
 *
 *   ALGASIM_CONTROL_PORT       control API + console port (default 9500)
 *   ALGASIM_PORT_<ID>          vendor-surface port per emulator, e.g.
 *                              ALGASIM_PORT_MSGRAPH, ALGASIM_PORT_SMTP_SINK
 *   ALGASIM_SCENARIOS          scenario directory (default: bundled scenarios/)
 *   ALGASIM_SEED               PRNG seed (default 1)
 *   ALGASIM_STATE_FILE         snapshot seeded state here so a container
 *                              restart does not wipe it (compose sets this)
 *   ALGASIM_OPT_IN             comma-separated opt-in emulator ids to serve
 *                              as well, e.g. "algapay"
 *   ALGASIM_RECORD_SCENARIO    "true" to capture control calls into a
 *                              replayable scenario (GET /control/recording)
 */
function packageRoot(): string {
  if (typeof __dirname !== 'undefined') {
    return join(__dirname, '..');
  }
  return join(dirname(fileURLToPath(import.meta.url)), '..');
}

const emulators = selectEmulators(process.env.ALGASIM_OPT_IN);

const ports: Record<string, number> = {};
for (const emulator of emulators) {
  const envName = `ALGASIM_PORT_${emulator.id.toUpperCase().replace(/-/g, '_')}`;
  const value = process.env[envName];
  if (value !== undefined) {
    ports[emulator.id] = Number(value);
  }
}

const scenarioDir = process.env.ALGASIM_SCENARIOS ?? join(packageRoot(), 'scenarios');

const host = new EmulatorHost({
  emulators,
  controlPort: Number(process.env.ALGASIM_CONTROL_PORT ?? 9500),
  ports,
  seed: Number(process.env.ALGASIM_SEED ?? 1),
  scenarios: existsSync(scenarioDir) ? loadScenarioDir(scenarioDir) : [],
  stateFile: process.env.ALGASIM_STATE_FILE,
  recordScenario: process.env.ALGASIM_RECORD_SCENARIO === 'true',
});

host.start().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});

const shutdown = async () => {
  await host.stop();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
