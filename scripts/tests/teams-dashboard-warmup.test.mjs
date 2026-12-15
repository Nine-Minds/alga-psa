import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { teamsSettingsWarmupPath, warmTeamsDashboard } from '../../e2e-tests/harness/warm-teams-dashboard.mjs';

const canonicalSettingsPath = '/msp/settings/integrations?category=providers';

async function fixture(t, defect) {
  const calls = [], sockets = new Set();
  const server = http.createServer(async (req, res) => {
    calls.push(req.url);
    const json = value => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(value)); };
    if (req.url === '/api/auth/csrf') {
      res.setHeader('Set-Cookie', ['authjs.csrf-token=csrf%7Csigned; Path=/; HttpOnly; SameSite=Lax']);
      return json({ csrfToken: 'csrf' });
    }
    if (req.url === '/api/auth/callback/credentials') {
      let body = ''; for await (const chunk of req) body += chunk;
      const form = new URLSearchParams(body);
      if (!req.headers.cookie?.includes('authjs.csrf-token=csrf%7Csigned') || form.get('csrfToken') !== 'csrf'
        || form.get('userType') !== 'internal' || form.get('email') !== 'fixture@example.test'
        || form.get('password') !== 'synthetic-password' || req.headers['x-auth-return-redirect'] !== '1') {
        res.statusCode = 403; return res.end();
      }
      res.setHeader('Set-Cookie', ['authjs.session-token.0=part1; Path=/; HttpOnly', 'authjs.session-token.1=part2; Path=/; HttpOnly',
        'authjs.csrf-token=; Max-Age=0; Path=/']);
      return json({ url: defect === 'wrong-origin' ? 'https://unexpected.example/dashboard'
        : defect === 'auth-redirect' ? `${origin}/auth/msp/signin?error=CredentialsSignin` : `${origin}/msp/dashboard` });
    }
    if (!req.headers.cookie?.includes('authjs.session-token.0=part1') || !req.headers.cookie?.includes('authjs.session-token.1=part2')
      || req.headers.cookie?.includes('authjs.csrf-token')) { res.statusCode = 401; return res.end(); }
    if (req.url === '/api/auth/session') return json({ user: { email: defect === 'wrong-session' ? 'other@example.test' : 'fixture@example.test' } });
    if (req.url === '/redirected') return res.end('Redirected');
    if (defect === 'timeout') return;
    if (defect === 'http-redirect') { res.writeHead(302, { Location: '/auth/msp/signin' }); return res.end(); }
    if (defect === 'server-error') res.statusCode = 500;
    res.setHeader('Content-Type', 'text/html');
    if (req.url === teamsSettingsWarmupPath) {
      // Like the app, canonicalize the legacy `?tab=integrations` link to its settings segment.
      res.removeHeader('Content-Type');
      res.writeHead(307, { Location: defect === 'settings-redirect' ? '/msp/dashboard' : canonicalSettingsPath });
      return res.end();
    }
    if (req.url === canonicalSettingsPath) {
      // Cold-compiled settings route: the provider tab only appears once the client renders it.
      res.write('<html>');
      return setTimeout(() => res.end(defect === 'missing-settings' ? '<main>Settings</main></html>'
        : defect === 'settings-error' ? '<button id="provider-credentials-microsoft-tab">Microsoft</button><div data-nextjs-error>Failure</div></html>'
        : `<script>setTimeout(() => { document.body.innerHTML = '<button id="provider-credentials-microsoft-tab">Microsoft</button>'; }, 100)</script></html>`), 30);
    }
    // Simulate cold compilation: response is streamed and only valid at EOF.
    res.write('<html>');
    setTimeout(() => res.end(defect === 'client-redirect' ? '<script>location.replace("/redirected")</script></html>' : defect === 'missing-dashboard' ? '</html>' : defect === 'delayed-marker' ? `<script>setTimeout(() => { document.body.innerHTML = '<main data-automation-id=\"dashboard-main\">Ready</main>'; }, 100)</script></html>` : defect === 'client-error' ? `<script>addEventListener('DOMContentLoaded', () => { document.body.innerHTML = '<main data-automation-id="dashboard-main">Ready</main><div data-' + 'nextjs-error>Failure</div>'; });</script></html>`
      : `<main data-automation-id="dashboard-main">Ready</main>${defect === 'error-boundary' ? '<script>$RX("B:0")</script>' : ''}</html>`), 30);
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); });
  return { calls, run: () => warmTeamsDashboard({ timeoutMs: defect === 'timeout' ? 150 : ['missing-dashboard', 'missing-settings'].includes(defect) ? 10000 : 15000,
    env: { E2E_BASE_URL: origin, E2E_DATABASE_ISOLATED: 'true', E2E_TEAMS_DEVELOPMENT: 'true',
      E2E_USER_EMAIL: 'fixture@example.test', E2E_USER_PASSWORD: 'synthetic-password' } }) };
}
test('warms a streamed dashboard through real CSRF, credential and chunked session cookies', async t => {
  const f = await fixture(t);
  assert.equal((await f.run()).status, 'passed');
  assert.deepEqual(f.calls, ['/api/auth/csrf', '/api/auth/callback/credentials', '/api/auth/session', '/msp/dashboard', '/msp/dashboard',
    teamsSettingsWarmupPath, canonicalSettingsPath]);
});

// Regression: the Teams journey's first navigation (provider settings) timed out on
// a cold development compile because only the dashboard had been warmed.
test('renders the Teams provider settings route before the journey starts', async t => {
  const f = await fixture(t);
  assert.equal((await f.run()).status, 'passed');
  assert.equal(f.calls.filter(path => path === teamsSettingsWarmupPath).length, 1);
  assert.ok(f.calls.indexOf(teamsSettingsWarmupPath) > f.calls.lastIndexOf('/msp/dashboard'));
  // Regression: the app's canonical redirect to /msp/settings/integrations is followed, not rejected.
  assert.equal(f.calls.filter(path => path === canonicalSettingsPath).length, 1);
});

for (const [defect, code] of [
  ['missing-settings', 'deadline-exceeded'],
  ['settings-error', 'settings-error-ui'],
  ['settings-redirect', 'settings-navigation-redirect'],
]) test(`fails warmup when the provider settings route does not render (${defect})`, async t => {
  const f = await fixture(t, defect);
  await assert.rejects(f.run(), error => {
    assert.equal(error.diagnostics.stage, 'settings');
    assert.equal(error.diagnostics.code, code);
    return true;
  });
  assert.equal(f.calls.filter(path => path === '/api/auth/callback/credentials').length, 1);
});
for (const defect of ['wrong-origin', 'auth-redirect', 'wrong-session', 'http-redirect', 'server-error', 'error-boundary', 'client-error', 'client-redirect', 'timeout']) {
  test(`rejects ${defect} without retrying authentication or following redirects`, async t => {
    const f = await fixture(t, defect);
    await assert.rejects(f.run(), error => {
      if (defect === 'client-error') {
        assert.equal(error.diagnostics.stage, 'hydration');
        assert.equal(error.diagnostics.code, 'dashboard-error-ui');
      }
      if (defect === 'client-redirect') {
        assert.equal(error.diagnostics.stage, 'hydration');
        assert.equal(error.diagnostics.code, 'dashboard-navigation-redirect');
      }
      return true;
    });
    assert.equal(f.calls.filter(path => path === '/api/auth/callback/credentials').length, 1);
    assert.equal(f.calls.includes('/auth/msp/signin'), false);
  });
}

for (const [defect, stage, code] of [
  ['missing-dashboard', 'hydration', 'deadline-exceeded'],
  ['error-boundary', 'dashboard', 'dashboard-error-sentinel'],
  ['wrong-session', 'session', 'session-identity-mismatch'],
  ['server-error', 'dashboard', 'unexpected-http-status'],
]) test(`reports sanitized ${defect} diagnostics from actual HTTP`, async t => {
  const f = await fixture(t, defect);
  await assert.rejects(f.run(), error => {
    assert.equal(error.diagnostics.stage, stage);
    assert.equal(error.diagnostics.code, code);
    assert.ok(error.diagnostics.elapsedMs >= 0);
    if (defect === 'missing-dashboard' || defect === 'error-boundary') {
      assert.equal(error.diagnostics.dashboardMarkerPresent, defect !== 'missing-dashboard');
      assert.equal(error.diagnostics.errorSentinelPresent, defect === 'error-boundary');
      assert.ok(error.diagnostics.htmlLength > 0);
    }
    const serialized = JSON.stringify(error);
    for (const forbidden of ['synthetic-password', 'fixture@example.test', 'part1', 'part2', '<html>', '$RX']) {
      assert.equal(serialized.includes(forbidden), false);
    }
    return true;
  });
});

test('hydrates a loading shell into a visible dashboard in real Chromium', async t => {
  const f = await fixture(t, 'delayed-marker');
  assert.equal((await f.run()).status, 'passed');
  assert.equal(f.calls.filter(path => path === '/msp/dashboard').length, 2);
});
