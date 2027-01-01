import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import React from 'react';
import { render } from 'ink-testing-library';
import { TuiApp } from '../lib/tui.mjs';

function makeStatus() {
  return {
    siteId: 'appliance-single-node',
    nodeIp: '10.0.0.2',
    connectivityMode: 'kubernetes-available',
    topBlocker: {
      layer: 'none',
      reason: 'No blocker detected',
      nextAction: 'No immediate action required.',
    },
    cluster: {
      apiReachable: true,
      status: 'healthy',
      nodeReadiness: [{ name: 'node-1', ready: true, status: 'True', message: '' }],
    },
    flux: {
      status: 'healthy',
      helmStatus: 'healthy',
      sources: [],
      kustomizations: [],
      helmReleases: [],
    },
    workloads: {
      status: 'healthy',
      components: [
        { name: 'alga-core', status: 'healthy', ready: '1/1', message: '' },
        { name: 'db', status: 'healthy', ready: '1/1', message: '' },
      ],
    },
    release: {
      selectedReleaseVersion: '1.0.0',
      appVersion: '1.0.0',
      manifestDigest: 'sha256:release',
      appUrl: 'https://psa.example.com',
    },
    configPaths: {
      configDir: '/tmp/site',
      kubeconfig: '/tmp/kubeconfig',
    },
  };
}

function makeEnv(overrides = {}) {
  return {
    runtime: {
      assetRoot: '/tmp',
      resetScript: '/tmp/reset-appliance-data.sh',
      supportBundleScript: '/tmp/collect-support-bundle.sh',
    },
    configBaseDir: '/tmp/config-base',
    siteIds: ['appliance-single-node'],
    siteSelectionRequired: false,
    site: {
      siteId: 'appliance-single-node',
      configDir: '/tmp/site',
      kubeconfig: '/tmp/kubeconfig',
      nodeIpFile: '/tmp/site/node-ip',
      appUrlFile: '/tmp/site/app-url',
    },
    paths: {
      kubeconfig: '/tmp/kubeconfig',
    },
    nodeIp: '10.0.0.2',
    appUrl: 'https://psa.example.com',
    ...overrides,
  };
}

function makeActions(overrides = {}) {
  return {
    collectStatus: async () => makeStatus(),
    runRepairRelease: async () => ({ ok: true }),
    runReset: async () => ({ ok: true }),
    runSupportBundle: async () => ({ ok: true }),
    listAppliancePods: async () => ({
      fetchedAt: '2026-03-25T12:00:00Z',
      namespaces: ['msp'],
      errors: [],
      pods: [
        {
          key: 'msp/alga-core-0',
          namespace: 'msp',
          name: 'alga-core-0',
          phase: 'Running',
          status: 'Running',
          ready: '2/2',
          restarts: 0,
          age: '10m',
        },
      ],
    }),
    readPodLogsTail: async () => ({
      ok: true,
      lines: [
        { timestamp: '2026-03-25T12:00:00Z', text: '2026-03-25T12:00:00Z ready' },
        { timestamp: '2026-03-25T12:00:01Z', text: '2026-03-25T12:00:01Z healthy' },
      ],
    }),
    readPodLogsSince: async () => ({ ok: true, lines: [] }),
    ...overrides,
  };
}

function renderOperator(t, { initialEnv = makeEnv(), actions = makeActions() } = {}) {
  const ui = render(React.createElement(TuiApp, { initialEnv, actions, onExit: () => {} }));
  t.after(() => ui.unmount());

  async function waitForFrame(pattern) {
    const matched = await t.waitFor(() => {
      const frame = ui.lastFrame() || '';
      assert.match(frame, pattern);
      return frame;
    }, { interval: 10, timeout: 5000 });
    // Ink subscribes the new frame's input handler in a React effect.
    await setImmediate();
    return matched;
  }

  function press(key, count = 1) {
    for (let index = 0; index < count; index += 1) {
      ui.stdin.write(key);
    }
  }

  async function openAction(steps, selection, destination) {
    await waitForFrame(/Node node-1: Ready/);
    press('j', steps);
    await waitForFrame(selection);
    press('\r');
    return waitForFrame(destination);
  }

  return { waitForFrame, press, openAction };
}

test('T007: Ink shell renders persistent layout regions instead of sequential prompt output', async (t) => {
  const ui = renderOperator(t);
  const frame = await ui.waitForFrame(/Node node-1: Ready/);
  assert.match(frame, /AlgaPSA Operator/);
  assert.match(frame, /Actions/);
  assert.match(frame, /Status Dashboard/);
  assert.match(frame, /Kubernetes:/);
  assert.doesNotMatch(frame, /Live Progress/);
  assert.doesNotMatch(frame, /Select \[1\]/);
});

test('T008: Ink repair form exposes cleanup options', async (t) => {
  const ui = renderOperator(t);
  const frame = await ui.openAction(2, /> Repair Release/, /Repair Release Form/);
  assert.match(frame, /Cleanup Failed Workloads/);
});

test('T008: Reset requires the site challenge before confirmation', async (t) => {
  const ui = renderOperator(t);
  const frame = await ui.openAction(4, /> Reset/, /Reset Form/);
  assert.match(frame, /Wipes namespace msp/);

  ui.press('\r');
  await ui.waitForFrame(/Reset confirmation mismatch/i);
  ui.press('WIPE appliance-single-node');
  await ui.waitForFrame(/Type WIPE appliance-single-node: WIPE appliance-single-node/);
  ui.press('\r');
  await ui.waitForFrame(/Reset Confirmation/);
});

test('site-bound actions defer to site picker when no site is selected', async (t) => {
  const initialEnv = makeEnv({
    siteIds: ['site-a', 'site-b'],
    siteSelectionRequired: true,
    suggestedSiteId: 'site-a',
    site: null,
    paths: { kubeconfig: null },
    nodeIp: '10.0.0.9',
    appUrl: 'http://10.0.0.9:3000',
  });
  const ui = renderOperator(t, { initialEnv });
  const frame = await ui.waitForFrame(/Selected appliance: unselected/);
  assert.match(frame, /> Status/);

  ui.press('\r');
  const picker = await ui.waitForFrame(/Select Appliance Site/);
  assert.match(picker, /continue to Status/);
});

test('T009: Ink shows live repair progress with the status summary and retains it on the dashboard', async (t) => {
  const repair = Promise.withResolvers();
  const ui = renderOperator(t, {
    actions: makeActions({
      runRepairRelease: async (_env, options) => {
        options.onProgress({ type: 'phase', phase: 'Helm', line: 'Helm phase' });
        options.onProgress({ type: 'line', line: 'helmrelease/alga-core reconciling' });
        await repair.promise;
        options.onProgress({ type: 'done', line: 'repair complete' });
        return { ok: true };
      },
    }),
  });

  await ui.openAction(2, /> Repair Release/, /Repair Release Form/);
  ui.press('\r');
  await ui.waitForFrame(/Repair Release Confirmation/);
  ui.press('\r');

  const running = await ui.waitForFrame(/helmrelease\/alga-core reconciling/);
  assert.match(running, /Repair Release status/);
  assert.match(running, /Live Progress[\s\S]*Helm phase/);
  repair.resolve();

  const completed = await ui.waitForFrame(/Repair Release completed successfully/);
  assert.match(completed, /Status Dashboard/);
  assert.match(completed, /Live Progress[\s\S]*Helm phase[\s\S]*helmrelease\/alga-core reconciling/);
  assert.match(completed, /DONE: repair complete/);
});

test('T010: Workload console lists appliance-scoped pods with status columns and preserves selection on refresh', async (t) => {
  const inventory = await makeActions().listAppliancePods();
  const [core] = inventory.pods;
  const db = { ...core, key: 'msp/db-0', name: 'db-0' };
  let pods = [core, db];
  const ui = renderOperator(t, {
    actions: makeActions({
      listAppliancePods: async () => ({ ...inventory, pods }),
    }),
  });

  const frame = await ui.openAction(1, /> Workloads/, /> alga-core-0/);
  assert.match(frame, /Namespace: msp/);
  assert.match(frame, /Ready\s+Restarts\s+Age/);

  ui.press('j');
  await ui.waitForFrame(/> db-0/);
  pods = [{ ...db, age: '11m' }, core];
  ui.press('r');
  await ui.waitForFrame(/> db-0.*11m/);
});

test('T011: Log viewer opens from workload list and Escape returns to workloads layout', async (t) => {
  const ui = renderOperator(t);
  await ui.openAction(1, /> Workloads/, /> alga-core-0/);
  ui.press('\r');
  const frame = await ui.waitForFrame(/12:00:00Z ready/);
  assert.match(frame, /Logs: msp\/alga-core-0/);

  ui.press('\u001B');
  const workloads = await ui.waitForFrame(/> alga-core-0/);
  assert.match(workloads, /Namespace: msp/);
});

test('T012: Log viewer prepends older chunks, toggles follow mode, and bounds line count', async (t) => {
  const ui = renderOperator(t, {
    actions: makeActions({
      readPodLogsTail: async (_env, _pod, { tailLines }) => {
        const lines = [];
        for (let index = 500 - tailLines; index < 500; index += 1) {
          const stamp = new Date(Date.UTC(2026, 2, 25, 12, 0, index)).toISOString();
          lines.push({ timestamp: stamp, text: `${stamp} line-${index}` });
        }
        return { ok: true, lines };
      },
      readPodLogsSince: async () => ({
        ok: true,
        lines: [{ timestamp: '2026-03-25T12:10:00Z', text: '2026-03-25T12:10:00Z live-line' }],
      }),
    }),
  });

  await ui.openAction(1, /> Workloads/, /> alga-core-0/);
  ui.press('\r');
  await ui.waitForFrame(/Lines: 120\s+Follow: on/);

  for (const count of [240, 360, 400]) {
    ui.press('\u001B[5~', 10); // Page Up to the first line
    await ui.waitForFrame(/Follow: paused\s+Top: 1\b/);
    ui.press('\r');
    await ui.waitForFrame(new RegExp(`Lines: ${count}\\b`));
  }

  ui.press('\u001B[6~', 25); // Page Down to resume following
  const frame = await ui.waitForFrame(/live-line/);
  assert.match(frame, /Lines: 400\s+Follow: on/);
});
