import { describe, expect, it } from 'vitest';
import {
  ACTION1_ALERT_SIGNALS, parseAction1Settings, type Action1Endpoint, type Action1Settings,
} from '../../../../lib/integrations/action1/contracts';
import {
  action1ObservationTimes, buildAction1Observations, evaluateAction1Signal,
} from '../../../../lib/integrations/action1/alerts/reconciliationFetcher';

const OBSERVED_AT = '2026-12-04T12:00:00.000Z';
const OBSERVED_AT_BY_SIGNAL = action1ObservationTimes(new Date(OBSERVED_AT));

function endpoint(overrides: Partial<Action1Endpoint> = {}): Action1Endpoint {
  return {
    id: 'endpoint-1', organization_id: 'org-1', name: 'WS-001', status: 'Connected',
    reboot_required: false, missing_updates: { critical: 0, other: 0 }, vulnerabilities: { critical: 0, other: 0 },
    ...overrides,
  } as Action1Endpoint;
}

function settings(overrides: Partial<Action1Settings> = {}): Action1Settings {
  const base = parseAction1Settings({});
  return { ...base, ...overrides, alerts: { ...base.alerts, ...(overrides.alerts ?? {}) } };
}

function allSignalsOn(graceMinutes = 0) {
  return Object.fromEntries(
    ACTION1_ALERT_SIGNALS.map(signal => [signal.id, { enabled: true, graceMinutes }]),
  ) as Action1Settings['alerts'];
}

describe('Action1 alert signal settings', () => {
  it('ships every signal off, with the PRD grace periods', () => {
    const parsed = parseAction1Settings({});
    expect(parsed.alerts).toEqual({
      ENDPOINT_OFFLINE: { enabled: false, graceMinutes: 24 * 60 },
      REBOOT_REQUIRED: { enabled: false, graceMinutes: 72 * 60 },
      MISSING_CRITICAL_UPDATES: { enabled: false, graceMinutes: 0 },
      CRITICAL_VULNERABILITIES: { enabled: false, graceMinutes: 0 },
    });
  });

  it('clamps a stored grace period to a week and ignores junk', () => {
    const parsed = parseAction1Settings({
      action1: {
        alerts: {
          ENDPOINT_OFFLINE: { enabled: true, graceMinutes: 99_999 },
          REBOOT_REQUIRED: { enabled: true, graceMinutes: -5 },
          MISSING_CRITICAL_UPDATES: { enabled: 'yes', graceMinutes: 'soon' },
        },
      },
    });
    expect(parsed.alerts.ENDPOINT_OFFLINE).toEqual({ enabled: true, graceMinutes: 7 * 24 * 60 });
    expect(parsed.alerts.REBOOT_REQUIRED).toEqual({ enabled: true, graceMinutes: 0 });
    // Anything but a literal true leaves the signal off.
    expect(parsed.alerts.MISSING_CRITICAL_UPDATES).toEqual({ enabled: false, graceMinutes: 0 });
  });
});

describe('Action1 condition evaluation', () => {
  it('ENDPOINT_OFFLINE fails on Disconnected and Pending Uninstall, with last_seen as the start', () => {
    const offline = evaluateAction1Signal('ENDPOINT_OFFLINE', endpoint({ status: 'Disconnected', last_seen: '2026-12-01_09-30-00' }), 'WS-001');
    expect(offline.failing).toBe(true);
    expect(offline.failingSince).toBe('2026-12-01T09:30:00.000Z');
    expect(evaluateAction1Signal('ENDPOINT_OFFLINE', endpoint({ status: 'Pending Uninstall' }), 'WS-001').failing).toBe(true);
    const online = evaluateAction1Signal('ENDPOINT_OFFLINE', endpoint({ status: 'Connected' }), 'WS-001');
    expect(online.failing).toBe(false);
    expect(online.failingSince).toBeNull();
  });

  it('REBOOT_REQUIRED has no provider-side start, so grace runs from Alga’s observation', () => {
    const failing = evaluateAction1Signal('REBOOT_REQUIRED', endpoint({ reboot_required: true }), 'WS-001');
    expect(failing).toMatchObject({ failing: true, failingSince: null, severity: 'minor' });
    expect(evaluateAction1Signal('REBOOT_REQUIRED', endpoint({ reboot_required: false }), 'WS-001').failing).toBe(false);
  });

  it('the two count signals fail only on a critical count above zero', () => {
    expect(evaluateAction1Signal('MISSING_CRITICAL_UPDATES', endpoint({ missing_updates: { critical: 2, other: 9 } }), 'WS-001').failing).toBe(true);
    expect(evaluateAction1Signal('MISSING_CRITICAL_UPDATES', endpoint({ missing_updates: { critical: 0, other: 9 } }), 'WS-001').failing).toBe(false);
    expect(evaluateAction1Signal('CRITICAL_VULNERABILITIES', endpoint({ vulnerabilities: { critical: 1, other: 0 } }), 'WS-001')).toMatchObject({
      failing: true, severity: 'critical',
    });
    expect(evaluateAction1Signal('CRITICAL_VULNERABILITIES', endpoint({ vulnerabilities: undefined }), 'WS-001').failing).toBe(false);
  });
});

describe('Action1 observation building', () => {
  it('gives each signal its own instant, so one round cannot swallow the next', () => {
    const times = Object.values(action1ObservationTimes(new Date(OBSERVED_AT)));
    expect(new Set(times).size).toBe(times.length);
    expect(times).toEqual([...times].sort());
    expect(times[0]).toBe(OBSERVED_AT);
  });

  const base = {
    tenantId: 'tenant-a', integrationId: 'integration-a', observedAtBySignal: OBSERVED_AT_BY_SIGNAL,
    endpointsByOrganization: new Map([['org-1', [endpoint({ status: 'Disconnected', last_seen: '2026-12-01_09-30-00', reboot_required: true, missing_updates: { critical: 3, other: 0 }, vulnerabilities: { critical: 1, other: 0 } })]]]),
  };

  it('builds nothing while every signal is off', () => {
    expect(buildAction1Observations({ ...base, settings: settings() })).toEqual([]);
  });

  it('builds one observation per endpoint per enabled signal, scoped to the organization', () => {
    const observations = buildAction1Observations({ ...base, settings: settings({ alerts: allSignalsOn() }) });
    expect(observations).toHaveLength(4);
    expect(observations.map(observation => observation.conditionKey).sort()).toEqual([
      'action1_critical_vulnerabilities', 'action1_endpoint_offline',
      'action1_missing_critical_updates', 'action1_reboot_required',
    ]);
    for (const observation of observations) {
      expect(observation).toMatchObject({ scopeKey: 'org-1', subjectKey: 'endpoint-1', evidence: 'failing' });
      expect(observation.event).toMatchObject({
        provider: 'action1', tenantId: 'tenant-a', integrationId: 'integration-a',
        externalDeviceId: 'endpoint-1', externalOrganizationId: 'org-1',
        sourceType: 'action1_endpoint_state', deviceName: 'WS-001',
      });
      // Nothing about the raw endpoint payload is carried into the event.
      expect(Object.keys(observation.event.raw)).not.toContain('serial');
    }
  });

  it('reports a healthy endpoint as healthy, with no severity', () => {
    const observations = buildAction1Observations({
      tenantId: 'tenant-a', integrationId: 'integration-a', observedAtBySignal: OBSERVED_AT_BY_SIGNAL,
      endpointsByOrganization: new Map([['org-1', [endpoint()]]]),
      settings: settings({ alerts: allSignalsOn() }),
    });
    expect(observations).toHaveLength(4);
    expect(observations.every(observation => observation.evidence === 'healthy')).toBe(true);
    expect(observations.every(observation => observation.event.severity === 'none')).toBe(true);
  });

  it('skips the count signals when the walk did not request patch counts', () => {
    const observations = buildAction1Observations({
      ...base, settings: settings({ alerts: allSignalsOn(), includePatchCounts: false }),
    });
    expect(observations.map(observation => observation.conditionKey).sort()).toEqual([
      'action1_endpoint_offline', 'action1_reboot_required',
    ]);
  });

  it('only produces observations for the organizations it was given', () => {
    const observations = buildAction1Observations({
      tenantId: 'tenant-a', integrationId: 'integration-a', observedAtBySignal: OBSERVED_AT_BY_SIGNAL,
      endpointsByOrganization: new Map(),
      settings: settings({ alerts: allSignalsOn() }),
    });
    expect(observations).toEqual([]);
  });
});
