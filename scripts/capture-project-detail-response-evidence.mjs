#!/usr/bin/env node

// Run once per policy state from the authorized Seattle review workspace.
// Verify the review revision with alga-workspace-source check before capture.
// Supply fixture markers through the environment. Values are never written to evidence.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from '@playwright/test';

const safeKeys = new Set([
  'project', 'projects', 'project_id', 'projectId', 'project_name', 'project_number',
  'client', 'clients', 'client_id', 'clientId', 'client_name', 'clientName',
  'contact', 'contacts', 'contact_name_id', 'contactId', 'contact_name', 'full_name',
  'selectedClient', 'selectedClientId', 'selectedContactId', 'description',
  'budgeted_hours', 'budgetedHours', 'task_id', 'task_name', 'description_rich_text',
]);

function json(text) {
  try { return JSON.parse(text); } catch { return undefined; }
}

export function summarizeResponse(body, contentType, markers) {
  const html = contentType.includes('text/html');
  const flight = html
    ? [...body.matchAll(/self\.__next_f\.push\((\[1,[^<]*?\])\)<\/script>/g)]
      .map((match) => json(match[1])?.[1] ?? '').join('')
    : body;
  const roots = contentType.includes('application/json')
    ? [['json', json(body)]]
    : flight.split('\n').flatMap((line) => {
      const row = /^([0-9a-f]+):([\[{].*)$/i.exec(line);
      return row ? [[row[1], json(row[2])]] : [];
    });

  const shapes = [];
  function visit(value, path, shape) {
    if (typeof value === 'string') {
      for (const [marker, expected] of Object.entries(markers)) {
        if (value === expected) shape.matches.add(marker + ' at ' + path);
      }
    } else if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${path}[${index}]`, shape));
    } else if (value && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) {
        const child = path + '.' + (safeKeys.has(key) ? key : '*');
        if (safeKeys.has(key)) shape.fields.add(child);
        visit(item, child, shape);
      }
    }
  }
  for (const [row, value] of roots) {
    const shape = { fields: new Set(), matches: new Set() };
    visit(value, '$', shape);
    if (shape.matches.size) shapes.push({ row, fields: [...shape.fields].sort(), matches: [...shape.matches].sort() });
  }
  // Keep a fallback for references or Flight encodings that are not plain JSON rows.
  const markerHits = Object.entries(markers).filter(([, value]) => (flight || body).includes(JSON.stringify(value))).map(([key]) => key);
  return { markerHits, shapes };
}

export function resolveAction(manifest, id) {
  if (!id) return null;
  const entry = manifest.node?.[id] ?? manifest.edge?.[id];
  return entry ? { exportedName: entry.exportedName ?? null, source: entry.filename ?? null } : null;
}

async function capture() {
  const { values } = parseArgs({ options: {
    origin: { type: 'string' }, revision: { type: 'string' }, policy: { type: 'string' },
    'build-dir': { type: 'string', default: join(homedir(), '.cache/alga-workspace/next-prod/active') },
    'status-file': { type: 'string', default: join(homedir(), '.config/alga-workspace/server-mode/status.json') },
    'storage-state': { type: 'string' }, 'settle-ms': { type: 'string', default: '2500' },
    help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log(`From the Seattle workspace checkout, install the Playwright Chromium browser
as the review user with \`npx playwright install chromium\` before the first capture.

PROJECT_ID=… PROJECT_NAME=… CLIENT_ID=… CLIENT_NAME=… [CONTACT_ID=… CONTACT_NAME=…]
node scripts/capture-project-detail-response-evidence.mjs --origin URL --revision SHA --policy disabled|enabled
Optional flags: --build-dir DIR --status-file FILE --storage-state FILE --settle-ms 2500
With no storage state, sign in as QA in the browser and press Enter in the terminal.
Use the guest fixture IDs and names, including CONTACT_ID and CONTACT_NAME when assigned.
Run once with QA's assignment disabled and once with it enabled, then restore disabled.
The policy flag labels the evidence. Change and verify the assignment in the app.
Redirect stdout to separate JSON evidence files outside the checkout. Keep any storage state private.
Review client marker hits by stage and resolved action. Array indices identify records
within each response. Check whether a client marker shares the fixture project's row,
or whether a directory contact/client pair shares a contact join key with that project.
Use the manifest from the same served build to investigate any unresolved action.`);
    return;
  }

  const origin = new URL(values.origin).origin;
  const revision = values.revision;
  const policy = values.policy;
  const settleMs = Number(values['settle-ms']);
  const markers = {
    projectId: process.env.PROJECT_ID, projectName: process.env.PROJECT_NAME,
    clientId: process.env.CLIENT_ID, clientName: process.env.CLIENT_NAME,
  };
  if (!/^[a-f0-9]{40}$/.test(revision ?? '') || !['enabled', 'disabled'].includes(policy) ||
      !Object.values(markers).every(Boolean) || !/^[a-f0-9-]{36}$/i.test(markers.projectId)) {
    throw new Error('Supply a full revision, policy mode, and the project and client fixture markers. See --help.');
  }
  if (!Number.isSafeInteger(settleMs) || settleMs < 1 || settleMs > 60000) {
    throw new Error('Use a settle interval from 1 to 60000 ms.');
  }
  if (process.env.CONTACT_ID) markers.contactId = process.env.CONTACT_ID;
  if (process.env.CONTACT_NAME) markers.contactName = process.env.CONTACT_NAME;
  const listRoute = '/msp/projects';
  const detailRoute = listRoute + '/' + markers.projectId;
  const buildDir = resolve(values['build-dir']);
  const buildId = readFileSync(join(buildDir, 'BUILD_ID'), 'utf8').trim();
  const asset = '/_next/static/' + encodeURIComponent(buildId) + '/_buildManifest.js';
  const localAsset = readFileSync(join(buildDir, 'static', buildId, '_buildManifest.js'), 'utf8');
  const manifest = JSON.parse(readFileSync(join(buildDir, 'server/server-reference-manifest.json'), 'utf8'));
  async function verifyBuild() {
    const status = JSON.parse(readFileSync(values['status-file'], 'utf8'));
    const servedAsset = await fetch(origin + asset, { redirect: 'error', signal: AbortSignal.timeout(10000) });
    if (status.activeMode !== 'prod' || status.prod?.builtRevision !== revision || status.prod.dirty !== false ||
        !servedAsset.ok || await servedAsset.text() !== localAsset) {
      throw new Error('Review origin and local clean production build did not match the supplied revision.');
    }
  }

  await verifyBuild();
  const browser = await chromium.launch({ headless: Boolean(values['storage-state']) });
  try {
    const context = await browser.newContext({ storageState: values['storage-state'] });
    const page = await context.newPage();
    if (!values['storage-state']) {
      await page.goto(origin + '/auth/msp/signin');
      const terminal = createInterface({ input: process.stdin, output: process.stderr });
      try { await terminal.question('Sign in to the review instance as QA, then press Enter. '); }
      finally { terminal.close(); }
    }

    const entries = [];
    let stage;
    let sequence = 0;
    const isTracked = (url) => url.origin === origin &&
      (url.pathname === listRoute || url.pathname === detailRoute || url.pathname.startsWith('/api/'));
    // Read bodies before delivery. Chromium can discard them on navigation or never return them.
    // Documents go to the browser untouched, since a fulfilled one loses its network origin.
    await context.route(isTracked, async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const captured = {
        stage,
        route: url.pathname.startsWith('/api/')
          ? url.pathname.replace(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/gi, ':id')
          : url.pathname,
        sequence: ++sequence,
      };
      const rawAction = await request.headerValue('next-action');
      const nextAction = /^[a-f0-9]{40,64}$/i.test(rawAction ?? '') ? rawAction : null;
      const info = { ...captured, method: request.method(), nextAction, action: resolveAction(manifest, nextAction) };
      const isDocument = request.resourceType() === 'document';
      let response;
      let body;
      try {
        if (isDocument) {
          await route.continue();
          response = await request.response();
        } else {
          response = await route.fetch({ maxRedirects: 0, timeout: 30000 });
        }
        body = await response.text();
      } catch {
        if (captured.stage) entries.push({ ...info, bodyUnavailable: true });
        if (!isDocument) await route.abort().catch(() => {});
        return;
      }
      const contentType = response.headers()['content-type'] ?? '';
      const format = /^(text\/x-component|application\/json|text\/html)(?:;|$)/.exec(contentType)?.[1];
      if (captured.stage && format) {
        const shape = summarizeResponse(body, contentType, markers);
        if (nextAction || shape.markerHits.length || shape.shapes.length) {
          entries.push({ ...info, status: response.status(), format, ...shape });
        }
      }
      // The page may have navigated away while the body was read.
      if (!isDocument) await route.fulfill({ response, body }).catch(() => {});
    });

    const waitForDetail = async () => {
      await page.waitForURL((url) => url.origin === origin && url.pathname === detailRoute);
      await page.getByRole('heading', { name: markers.projectName, exact: true }).waitFor();
      // Bound the secondary-load window. Background polling can keep networkidle from settling.
      await page.waitForTimeout(settleMs);
    };

    stage = 'direct-entry';
    await page.goto(origin + detailRoute);
    await waitForDetail();
    stage = 'reload';
    await page.reload();
    await waitForDetail();
    stage = 'projects-list';
    await page.goto(origin + listRoute);
    const link = page.locator('a[href="' + detailRoute + '"]').first();
    await link.waitFor();
    stage = 'projects-soft-navigation';
    await link.click();
    await waitForDetail();
    stage = undefined;
    await context.unrouteAll({ behavior: 'wait' });
    await verifyBuild();
    entries.sort((left, right) => left.sequence - right.sequence);
    const detailMetadataStages = [...new Set(entries.filter(({ action }) => action?.exportedName === 'getProjectMetadata')
      .map(({ stage }) => stage))];
    process.stdout.write(JSON.stringify({ revision, buildId, policy, settleMs, detailMetadataStages, entries }, null, 2) + '\n');
  } finally {
    await browser.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  capture().catch(() => {
    console.error('Capture failed. Check --help, browser availability, QA sign-in, fixture and served build. No evidence was emitted.');
    process.exitCode = 1;
  });
}
