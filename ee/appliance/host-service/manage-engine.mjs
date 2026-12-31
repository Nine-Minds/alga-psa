// Post-install Management surface engine.
//
// Pure-ish backend logic for the Manage area (status aggregation, license
// apply, app-URL/DNS settings, control-plane upgrade request). All external
// effects (kubectl, the host-agent socket, registry resolves, file reads) are
// injected so server.mjs can wire its kubectl queue and tests can inject fakes.

import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_UPDATE_OWNER_MAX_AGE_MS,
  classifyUpdateOwner,
  interruptedUpdateState,
  isPidAlive
} from './update-ownership.mjs';
import http from 'node:http';
import { appUrlFromInput, hostFromAppUrl, setYamlScalar } from './setup-engine.mjs';
import { licenseSeedFromRedeem } from './install-code.mjs';

const JWS_RE = /^[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+$/;

// Licenses whose expiry lands beyond this are treated as perpetual. No genuine
// commercial term runs to 2100; far-future values (e.g. the 9999999999
// "all nines" sentinel = 2286-11-20) are placeholders meaning "never expires".
const PERPETUAL_EXP_THRESHOLD_MS = Date.UTC(2100, 0, 1);

function nowMs() {
  return new Date().getTime();
}

function nowIso() {
  return new Date().toISOString();
}

function readJsonFile(file) {
  try {
    if (!file || !fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeSecureJsonFile(targetFile, value) {
  const dir = path.dirname(targetFile);
  fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
  fs.writeFileSync(targetFile, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(targetFile, 0o600);
}

// --- License ---------------------------------------------------------------

export function isWellFormedLicenseJws(token) {
  return typeof token === 'string' && JWS_RE.test(token.trim());
}

// Decode the (unverified) JWS payload to surface edition/expiry. The app
// validates the signature at runtime; this is display/status only.
export function decodeLicenseClaims(token) {
  try {
    const part = String(token || '').split('.')[1];
    if (!part) return null;
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const json = Buffer.from(b64, 'base64').toString('utf8');
    return JSON.parse(json);
  } catch {
    return null;
  }
}

export function licenseStatusFromClaims(claims, editionFallback) {
  // The token's tier is the license edition the portal displays; editionFallback
  // is only the build/registry edition ('ee'/'ce'/essentials) and must not mask
  // an active Pro license (remote-support gating reads this value).
  const tokenEdition = claims && (claims.tier || claims.edition);
  const out = {
    edition: tokenEdition || editionFallback || null,
    expiresAt: null,
    perpetual: false,
    status: 'unknown'
  };
  const exp = claims && claims.exp;
  if (exp) {
    const ms = Number(exp) * 1000;
    if (Number.isFinite(ms) && ms > 0) {
      if (ms >= PERPETUAL_EXP_THRESHOLD_MS) {
        // Sentinel / far-future expiry — surface "perpetual" rather than a
        // literal year-2286 date.
        out.perpetual = true;
        out.status = 'active';
      } else {
        out.expiresAt = new Date(ms).toISOString();
        out.status = ms > nowMs() ? 'active' : 'expired';
      }
    }
  }
  return out;
}

function decodeSecretValue(value) {
  if (typeof value !== 'string') return '';
  try {
    return Buffer.from(value, 'base64').toString('utf8');
  } catch {
    return '';
  }
}

// Read the live license_state row from the app, falling back to the
// appliance-license-seed secret. The secret is only a last-activation snapshot,
// so any live-read failure is recorded as `liveError` — the caller and the
// operator must be able to tell "the app was unreachable" apart from "this
// install has no license".
export async function readLicenseStatus(deps) {
  const {
    kube,
    namespace = 'msp',
    secretName = 'appliance-license-seed',
    appDeployment = 'alga-core-sebastian',
    appNamespace = 'msp'
  } = deps;

  let liveError = null;
  try {
    const live = await kube.run(`exec -i deploy/${appDeployment} -n ${appNamespace} -c sebastian -- node /app/server/scripts/appliance-license-status.mjs`);
    if (!live?.ok) {
      liveError = 'app_unreachable';
    } else {
      let body = null;
      try { body = JSON.parse(String(live.stdout || '').trim()); } catch { liveError = 'invalid_response'; }
      if (!liveError) {
        if (body?.ok && body.row) {
          return {
            ...licenseStatusFromClaims(decodeLicenseClaims(body.row.license_token), body.row.edition_choice),
            source: 'live',
            liveError: null,
            lastCheckinAt: body.row.last_checkin_at
          };
        }
        liveError = body?.ok === false ? 'license_read_failed' : 'invalid_response';
      }
    }
  } catch {
    liveError = 'app_unreachable';
  }

  const res = await kube.json(`get secret ${secretName} -n ${namespace}`);
  if (!res || !res.ok || !res.value || !res.value.data) {
    return { edition: null, expiresAt: null, perpetual: false, status: 'unknown', source: 'seed-fallback', liveError: liveError || 'secret_unavailable' };
  }
  const data = res.value.data;
  const token = decodeSecretValue(data.LICENSE_TOKEN);
  // INSTALL_EDITION (essentials|pro, from the install-code redeem) is the
  // registry edition the portal shows; EDITION_CHOICE is only the build edition.
  const edition = decodeSecretValue(data.INSTALL_EDITION) || decodeSecretValue(data.EDITION_CHOICE) || null;
  const claims = token ? decodeLicenseClaims(token) : null;
  return { ...licenseStatusFromClaims(claims, edition), source: 'seed-fallback', liveError };
}

// The live license read execs a fresh Node process inside the app pod (module
// load + a new database connection), and it used to run twice per Manage poll
// (once for the license panel, once for Support Mode eligibility) — every 60s
// on the Overview alone. The license only changes through apply/redeem (which
// invalidate) and a daily check-in, so share one read per TTL. Degraded reads
// (app unreachable, seed fallback) expire quickly so recovery shows promptly.
export const LICENSE_STATUS_TTL_MS = 5 * 60 * 1000;
export const LICENSE_STATUS_DEGRADED_TTL_MS = 30 * 1000;

export function createLicenseStatusCache({
  read,
  ttlMs = LICENSE_STATUS_TTL_MS,
  degradedTtlMs = LICENSE_STATUS_DEGRADED_TTL_MS,
  now = () => Date.now()
}) {
  let cached = null;
  let inFlight = null;
  let generation = 0;

  return {
    get() {
      if (cached && now() < cached.expiresAt) return Promise.resolve(cached.value);
      if (inFlight) return inFlight;
      const startedGeneration = generation;
      const flight = Promise.resolve()
        .then(read)
        .then((value) => {
          // An invalidate() during the read means this value may predate the
          // change; hand it to the waiting caller but do not keep it.
          if (startedGeneration === generation) {
            const degraded = !value || value.source !== 'live' || Boolean(value.liveError);
            cached = { value, expiresAt: now() + (degraded ? degradedTtlMs : ttlMs) };
          }
          return value;
        })
        .finally(() => { if (inFlight === flight) inFlight = null; });
      inFlight = flight;
      return flight;
    },
    // Callers after an invalidate() start a fresh read rather than joining one
    // that began before the change.
    invalidate() {
      generation += 1;
      cached = null;
      inFlight = null;
    }
  };
}

function parseWorkflowResult(execResult) {
  // The in-pod scripts print a structured JSON result to stdout AND exit
  // nonzero on failure, so stdout wins whenever it parses — a nonzero exit
  // must not mask structured codes like invalid_claim_code.
  try { return JSON.parse(execResult.stdout.trim()); }
  catch {
    if (!execResult?.ok) return { ok: false, code: 'app_unavailable', error: 'The app is still starting — try again shortly.' };
    return { ok: false, code: 'invalid_response', error: 'The app returned an invalid activation response.' };
  }
}

const REDEEM_ERRORS = {
  invalid_claim_code: 'Invalid claim code. Check the code and try again.',
  expired_claim_code: 'Claim code has expired. Request a new one from your licensing portal.',
  consumed_claim_code: 'Claim code has already been used.',
  superseded_claim_code: 'Claim code was superseded. Request the newest code from your licensing portal.',
  install_code_not_activation: 'This is an install code, not an activation code. Get an activation code from your licensing portal after buying Pro.',
  tenant_mismatch: 'This code or license belongs to a different account — get one for this appliance from your licensing portal.',
};

export async function redeemClaimCode({ claimCode, kube, namespace = 'msp', secretName = 'appliance-license-seed', appDeployment = 'alga-core-sebastian', appNamespace = 'msp' }) {
  const normalized = String(claimCode || '').trim().toUpperCase().replace(/[\s-]/g, '');
  if (!normalized) return { ok: false, status: 400, error: 'A claim code is required.' };
  const executed = await kube.run(`exec -i deploy/${appDeployment} -n ${appNamespace} -c sebastian -- node /app/server/scripts/appliance-redeem-claim-code.mjs`, { stdin: JSON.stringify({ claimCode: normalized }) });
  const body = parseWorkflowResult(executed);
  if (!body.ok) return { ok: false, status: body.code === 'app_unavailable' ? 503 : 400, error: REDEEM_ERRORS[body.code] || body.error };
  const literals = licenseSeedFromRedeem(body.result);
  const data = Object.fromEntries(Object.entries(literals).map(([key, value]) => [key, Buffer.from(String(value), 'utf8').toString('base64')]));
  const patch = JSON.stringify({ data });
  const patched = await kube.run(`patch secret ${secretName} -n ${namespace} --type merge -p ${kube.quote(patch)}`);
  if (!patched.ok) return { ok: false, status: 412, error: 'License active; recovery seed not yet updated — retry activation.' };
  return { ok: true, result: body.result };
}

export async function applyLicense(deps) {
  const {
    licenseKey,
    kube,
    namespace = 'msp',
    secretName = 'appliance-license-seed',
    appDeployment = 'alga-core-sebastian',
    appNamespace = 'msp'
  } = deps;

  const token = String(licenseKey || '').trim();
  if (!token) {
    return { ok: false, status: 400, error: 'A license key is required.' };
  }
  if (!isWellFormedLicenseJws(token)) {
    return { ok: false, status: 400, error: 'Invalid license key format. Expected a signed JWS (three dot-separated base64url segments).' };
  }

  const executed = await kube.run(`exec -i deploy/${appDeployment} -n ${appNamespace} -c sebastian -- node /app/server/scripts/appliance-apply-license-key.mjs`, { stdin: JSON.stringify({ licenseKey: token }) });
  const applied = parseWorkflowResult(executed);
  if (!applied.ok) return { ok: false, status: applied.code === 'app_unavailable' ? 503 : 400, error: REDEEM_ERRORS[applied.code] || applied.error };

  // Patch only LICENSE_TOKEN so the edition and any connected-refresh fields are
  // preserved. Secret.data values are base64.
  const tokenB64 = Buffer.from(token, 'utf8').toString('base64');
  const patch = JSON.stringify({ data: { LICENSE_TOKEN: tokenB64 } });
  const patched = await kube.run(`patch secret ${secretName} -n ${namespace} --type merge -p ${kube.quote(patch)}`);
  if (!patched.ok) {
    return { ok: false, status: 412, error: `Could not update the license secret: ${(patched.stderr || patched.stdout || '').trim()}` };
  }

  return { ok: true, result: applied.result };
}

// --- Settings: app URL / DNS ----------------------------------------------

export async function applyAppUrl(deps) {
  const {
    appHostname,
    dnsMode = 'system',
    dnsServers = '',
    kube,
    releaseSelectionFile,
    setupInputsFile,
    valuesNamespace = 'alga-system',
    valuesConfigMapName = 'appliance-values-alga-core',
    temporalWorkerValuesConfigMapName = 'appliance-values-temporal-worker',
    helmReleaseName = 'alga-core',
    temporalWorkerHelmReleaseName = 'temporal-worker',
    timestamp
  } = deps;

  const appUrl = appUrlFromInput(appHostname);
  if (!appUrl) {
    return { ok: false, status: 400, error: 'An app URL / hostname is required.' };
  }
  if (!['system', 'custom'].includes(dnsMode)) {
    return { ok: false, status: 400, error: 'Invalid DNS mode. Use system or custom.' };
  }
  const host = hostFromAppUrl(appUrl);

  // 1. Read and rewrite both values ConfigMaps before applying either one.
  //    The app keeps its internal service URL, while recipient-facing links
  //    from temporal-worker follow the operator's public hostname.
  const valuesTargets = [
    {
      configMapName: valuesConfigMapName,
      valuesKeyPrefix: 'alga-core.',
      rewrite(yaml) {
        let updated = setYamlScalar(yaml, ['appUrl'], JSON.stringify(appUrl));
        updated = setYamlScalar(updated, ['host'], JSON.stringify(host));
        return setYamlScalar(updated, ['domainSuffix'], '""');
      }
    },
    {
      configMapName: temporalWorkerValuesConfigMapName,
      valuesKeyPrefix: 'temporal-worker.',
      rewrite(yaml) {
        return setYamlScalar(yaml, ['publicBaseUrl'], JSON.stringify(appUrl));
      }
    }
  ];
  const manifests = [];

  for (const target of valuesTargets) {
    const cm = await kube.json(`get configmap ${target.configMapName} -n ${valuesNamespace}`);
    if (!cm || !cm.ok || !cm.value || !cm.value.data) {
      return { ok: false, status: 412, error: `Could not read ${target.configMapName} in ${valuesNamespace}.` };
    }
    const dataKeys = Object.keys(cm.value.data);
    const valuesKey = dataKeys.find((key) => key.startsWith(target.valuesKeyPrefix)) || dataKeys[0];
    if (!valuesKey) {
      return { ok: false, status: 412, error: `${target.configMapName} has no values data key.` };
    }

    let yaml = cm.value.data[valuesKey];
    try {
      yaml = target.rewrite(yaml);
    } catch (error) {
      return {
        ok: false,
        status: 412,
        error: `Could not rewrite app URL in ${target.configMapName}: ${error instanceof Error ? error.message : String(error)}`
      };
    }

    manifests.push({
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: { name: target.configMapName, namespace: valuesNamespace },
      data: { [valuesKey]: yaml.endsWith('\n') ? yaml : `${yaml}\n` }
    });
  }

  // 2. Apply the updated ConfigMaps with their existing data keys preserved.
  for (const manifest of manifests) {
    const applied = await kube.apply(manifest);
    if (!applied.ok) {
      return {
        ok: false,
        status: 412,
        error: `Could not apply updated ${manifest.metadata.name} values: ${(applied.stderr || applied.stdout || '').trim()}`
      };
    }
  }

  // 3. Persist the operator intent in release-selection.json so the next update
  //    re-applies it (and does not silently reset the URL).
  if (releaseSelectionFile) {
    const selection = readJsonFile(releaseSelectionFile) || {};
    selection.runtime = {
      ...(selection.runtime || {}),
      appHostname: appUrl,
      dnsMode,
      dnsServers: dnsMode === 'custom' ? String(dnsServers || '').trim() : ''
    };
    selection.updatedAt = nowIso();
    try {
      writeSecureJsonFile(releaseSelectionFile, selection);
    } catch (error) {
      return { ok: false, status: 412, error: `Values applied but could not persist release selection: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  // 3b. Keep setup-inputs.json in sync. The host cluster-DNS reconciler reads
  //     the persisted setup inputs (never shell-evaluated) to decide the cluster
  //     upstream resolvers, so a custom DNS selection made here MUST also land
  //     there or the appliance would keep using the previous resolver.
  if (setupInputsFile) {
    const inputs = readJsonFile(setupInputsFile) || {};
    const nextInputs = {
      ...inputs,
      appHostname: appUrl,
      dnsMode,
      dnsServers: dnsMode === 'custom' ? String(dnsServers || '').trim() : ''
    };
    try {
      writeSecureJsonFile(setupInputsFile, nextInputs);
    } catch (error) {
      return { ok: false, status: 412, error: `Values applied but could not persist setup inputs: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  // 4. Reconcile both HelmReleases so the public URL reaches the app and worker.
  const ts = timestamp || String(Math.floor(nowMs() / 1000));
  for (const releaseName of [helmReleaseName, temporalWorkerHelmReleaseName]) {
    const reconciled = await kube.run(`annotate helmrelease ${releaseName} -n ${valuesNamespace} reconcile.fluxcd.io/requestedAt=${ts} --overwrite`);
    if (!reconciled.ok) {
      return {
        ok: false,
        status: 412,
        error: `Values applied but ${releaseName} HelmRelease reconcile failed: ${(reconciled.stderr || reconciled.stdout || '').trim()}`
      };
    }
  }
  return { ok: true, appUrl, host };
}

// --- Control-plane upgrade request (-> host-agent over the socket) ----------

// LEVERAGE: friction appliance-host-agent-out-of-band — the control plane is
// delivered via the OCI release channel, but this upgrade hops to the host-agent
// (a host systemd service baked at install) which the channel can't update. So a
// new control-plane image can call a host-agent route an older install lacks
// (-> relayed 404 {"error":"not found"}). The host should be inside the update
// plane, or the upgrade shouldn't depend on a separately-shipped host-agent route.
export function requestControlPlaneUpgrade(deps) {
  const { hostAgentSocket = '/run/alga-appliance/host-agent.sock', timeoutMs = 10000 } = deps;
  return new Promise((resolve) => {
    if (!fs.existsSync(hostAgentSocket)) {
      resolve({ ok: false, status: 503, error: `Host agent socket not available at ${hostAgentSocket}.` });
      return;
    }
    const req = http.request(
      { socketPath: hostAgentSocket, path: '/v1/control-plane/upgrade', method: 'POST', timeout: timeoutMs },
      (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(body); } catch {}
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve({ ok: true, status: 202, result: parsed || { ok: true, started: true } });
          } else {
            resolve({ ok: false, status: res.statusCode || 502, error: (parsed && parsed.error) || `Host agent returned ${res.statusCode}.` });
          }
        });
      }
    );
    req.on('timeout', () => { req.destroy(new Error('host agent request timed out')); });
    req.on('error', (err) => { resolve({ ok: false, status: 502, error: `Host agent request failed: ${err.message}` }); });
    req.end();
  });
}

// --- Status aggregation ----------------------------------------------------

function mapUpdateStatus(installStateStatus) {
  switch (installStateStatus) {
    case 'update-queued':
    case 'update-running':
    case 'release-config-running':
    // The update engine's storage-reconcile step writes its own phase statuses
    // to the shared install-state file; without these the Manage UI would show
    // an in-flight update as idle for the entire storage phase.
    case 'storage-install-running':
      return 'running';
    case 'update-complete':
      return 'complete';
    case 'update-blocked':
    case 'release-config-blocked':
    case 'runtime-values-blocked':
    case 'storage-install-blocked':
      return 'blocked';
    default:
      return 'idle';
  }
}

function digestOf(imageRef) {
  if (typeof imageRef !== 'string') return null;
  const at = imageRef.indexOf('@sha256:');
  return at >= 0 ? imageRef.slice(at + 1) : null;
}

// Live readiness of a HelmRelease's Ready condition. Returns true/false, or null
// when it cannot be determined (kube error / not found) — callers must treat null
// as "unknown" and not as a failure.
async function isHelmReleaseReady(kube, namespace, name) {
  try {
    const res = await kube.json(`get helmrelease ${name} -n ${namespace}`);
    if (!res || !res.ok || !res.value) return null;
    const condition = (res.value.status?.conditions || []).find((c) => c.type === 'Ready');
    if (!condition) return null;
    return condition.status === 'True';
  } catch {
    return null;
  }
}

export async function collectManageStatus(deps) {
  const {
    kube,
    releaseSelectionFile,
    installStateFile,
    cpUpgradeStatusFile,
    valuesNamespace = 'alga-system',
    valuesConfigMapName = 'appliance-values-alga-core',
    cpNamespace = 'alga-appliance-control-plane',
    cpDeployment = 'appliance-control-plane',
    resolveControlPlaneRef,
    resolveReleaseManifest,
    appHelmReleaseNamespace = 'alga-system',
    appHelmReleaseName = 'alga-core',
    updateOwnerNowMs = Date.now(),
    updateOwnerIsPidAlive = isPidAlive,
    updateOwnerMaxAgeMs = DEFAULT_UPDATE_OWNER_MAX_AGE_MS,
    licenseNamespace = 'msp',
    licenseSecretName = 'appliance-license-seed',
    licenseAppDeployment = 'alga-core-sebastian',
    licenseAppNamespace = 'msp',
    // Optional cached reader (createLicenseStatusCache().get). Omitted, the
    // license is read live; includeLicense=false skips it entirely (the
    // Overview's update banner needs no license).
    readLicense = null,
    includeLicense = true
  } = deps;

  const selection = readJsonFile(releaseSelectionFile) || {};
  const installState = readJsonFile(installStateFile) || {};
  const cpUpgrade = readJsonFile(cpUpgradeStatusFile) || {};

  const channel = selection.selectedChannel || 'stable';

  // Control-plane digests.
  let runningDigest = null;
  try {
    const dep = await kube.json(`get deployment ${cpDeployment} -n ${cpNamespace}`);
    const image = dep && dep.ok && dep.value && dep.value.spec
      ? dep.value.spec.template.spec.containers[0].image
      : null;
    runningDigest = digestOf(image);
  } catch { /* best effort */ }

  let resolvedRef = null;
  try { resolvedRef = resolveControlPlaneRef ? await resolveControlPlaneRef(channel) : null; } catch { /* best effort */ }
  const resolvedDigest = digestOf(resolvedRef) || (resolvedRef && resolvedRef.includes('sha256:') ? resolvedRef.split('@').pop() : null);
  const upgradeAvailable = Boolean(runningDigest && resolvedDigest && runningDigest !== resolvedDigest);

  // App release update availability. The box pins the channel -> release-manifest
  // digest at install time (selection.manifestDigest). Re-resolve the channel's
  // *current* manifest digest and compare: a moved channel tag (e.g. a published
  // pointer-update) points at new app images but never reaches an installed box
  // until an operator runs an update. Without this, app.updateAvailable was a
  // hardcoded false, so the Manage UI could never surface — or offer — an update.
  // LEVERAGE: pattern appliance-channel-digest-drift — "resolve channel ref, diff
  // against the installed/pinned digest -> available?" is now written twice here
  // (control-plane image above, app release below). A shared helper
  // (installedDigest + resolver -> { available, resolvedDigest }) would dedupe it.
  let resolvedReleaseDigest = null;
  let resolvedReleaseVersion = null;
  try {
    if (resolveReleaseManifest && selection.manifestDigest) {
      const resolved = await resolveReleaseManifest(channel, {
        registryHost: selection.registryHost,
        releaseRepository: selection.repository
      });
      resolvedReleaseDigest = resolved?.manifestDigest || null;
      resolvedReleaseVersion = resolved?.manifest?.version || null;
    }
  } catch { /* best effort — leave updateAvailable false when the registry is unreachable */ }
  const updateAvailable = Boolean(
    selection.manifestDigest && resolvedReleaseDigest && selection.manifestDigest !== resolvedReleaseDigest
  );

  // App URL / DNS (from persisted operator intent).
  const runtime = selection.runtime || {};
  const appUrl = {
    url: runtime.appHostname || null,
    host: runtime.appHostname ? hostFromAppUrl(runtime.appHostname) : null,
    dnsMode: runtime.dnsMode || 'system',
    dnsServers: runtime.dnsServers ? String(runtime.dnsServers).split(',').map((s) => s.trim()).filter(Boolean) : []
  };

  // License. readLicenseStatus records its own live-read diagnostic; the default
  // here only applies if the read itself throws unexpectedly.
  let license = { edition: null, expiresAt: null, perpetual: false, status: 'unknown', source: 'seed-fallback', liveError: 'status_unavailable' };
  if (includeLicense) {
    try {
      license = readLicense
        ? await readLicense()
        : await readLicenseStatus({
          kube,
          namespace: licenseNamespace,
          secretName: licenseSecretName,
          appDeployment: licenseAppDeployment,
          appNamespace: licenseAppNamespace
        });
    } catch { /* best effort — keep the diagnosable default above */ }
  } else {
    license = null;
  }

  // App-update status, reconciled against live reality. install-state persists the
  // *last* update attempt's outcome, which goes stale: a block that has since
  // converged (or a transient that recovered) must not keep showing as a current
  // error. If the alga-core HelmRelease is actually Ready, rollout/convergence
  // failures are stale and can be hidden. An interrupted transaction is different:
  // readiness does not prove that the attempted update reached a terminal state.
  const ownerClassification = classifyUpdateOwner(installState, {
    nowMs: updateOwnerNowMs,
    isPidAlive: updateOwnerIsPidAlive,
    maxAgeMs: updateOwnerMaxAgeMs
  });
  const effectiveInstallState = ['dead', 'aged', 'invalid'].includes(ownerClassification.status)
    ? interruptedUpdateState(installState, ownerClassification, new Date(updateOwnerNowMs).toISOString())
    : installState;
  let appUpdateStatus = mapUpdateStatus(effectiveInstallState.status);
  let appUpdateMessage = effectiveInstallState.lastAction || null;
  const isInterrupted = effectiveInstallState.failure?.category === 'update-interrupted';
  if (
    appUpdateStatus === 'blocked'
    && !isInterrupted
    && (await isHelmReleaseReady(kube, appHelmReleaseNamespace, appHelmReleaseName)) === true
  ) {
    appUpdateStatus = 'idle';
    appUpdateMessage = null;
  }

  return {
    app: {
      version: selection.selectedReleaseVersion || null,
      channel,
      updateAvailable,
      availableVersion: updateAvailable ? resolvedReleaseVersion : null,
      pinnedReleaseDigest: selection.manifestDigest || null,
      resolvedReleaseDigest,
      update: {
        status: appUpdateStatus,
        message: appUpdateMessage,
        code: effectiveInstallState.failure?.code || null,
        category: effectiveInstallState.failure?.category || null,
        suspectedCause: effectiveInstallState.failure?.suspectedCause || null,
        suggestedNextStep: effectiveInstallState.failure?.suggestedNextStep || null,
        retrySafe: effectiveInstallState.failure?.retrySafe ?? null,
        startedAt: effectiveInstallState.update?.owner?.startedAt || effectiveInstallState.update?.startedAt || null,
        requestedChannel: effectiveInstallState.update?.requestedChannel || null
      }
    },
    controlPlane: {
      channel,
      runningDigest,
      resolvedDigest,
      upgradeAvailable,
      upgrade: { status: cpUpgrade.status || 'idle', message: cpUpgrade.message || null }
    },
    license,
    appUrl
  };
}
