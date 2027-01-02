#!/usr/bin/env node
import { readFile, stat } from 'node:fs/promises';

class ReplayError extends Error {}

function requireCondition(condition, message) {
  if (!condition) throw new ReplayError(message);
}

async function replay(fixturePath) {
  const metadata = await stat(fixturePath);
  requireCondition(metadata.isFile() && (metadata.mode & 0o077) === 0, 'Use a private fixture JSON file with mode 0600.');
  const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
  for (const field of ['baseUrl', 'tenantId', 'tenantSlug', 'portalUserId', 'portalEmail', 'portalPassword',
    'contactId', 'documentId', 'expectedFile', 'apiKey']) {
    requireCondition(typeof fixture[field] === 'string' && fixture[field].length > 0, `Missing fixture field ${field}.`);
  }

  const baseUrl = new URL(fixture.baseUrl);
  requireCondition(['https:', 'http:'].includes(baseUrl.protocol) && !baseUrl.username && !baseUrl.password,
    'Supply the origin of the review application.');
  for (const field of ['tenantId', 'portalUserId', 'contactId', 'documentId']) {
    requireCondition(/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(fixture[field]), `Invalid fixture UUID field ${field}.`);
  }
  const expected = await readFile(fixture.expectedFile);
  requireCondition(expected.length >= 32, 'Use a distinct test file with at least 32 bytes.');

  const cookies = new Map();
  const cookieHeader = () => [...cookies.values()].join('; ');
  function storeCookies(response) {
    for (const header of response.headers.getSetCookie()) {
      const cookie = header.split(';', 1)[0];
      const separator = cookie.indexOf('=');
      const name = cookie.slice(0, separator);
      if (separator === cookie.length - 1) cookies.delete(name);
      else cookies.set(name, cookie);
    }
  }
  const request = (path, init = {}) => fetch(new URL(path, baseUrl), {
    ...init, redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(20_000),
  });

  const csrf = await request('/api/auth/csrf');
  requireCondition(csrf.ok, `CSRF request returned HTTP ${csrf.status}.`);
  storeCookies(csrf);
  const { csrfToken } = await csrf.json();
  requireCondition(typeof csrfToken === 'string' && csrfToken.length > 0, 'The CSRF response omitted the token.');
  const login = await request('/api/auth/callback/credentials', {
    method: 'POST',
    headers: { cookie: cookieHeader(), 'x-auth-return-redirect': '1' },
    body: new URLSearchParams({
      csrfToken,
      email: fixture.portalEmail,
      password: fixture.portalPassword,
      userType: 'client',
      tenant: fixture.tenantSlug,
      callbackUrl: new URL('/client-portal/dashboard', baseUrl).href,
    }),
  });
  storeCookies(login);
  await login.body?.cancel();

  // Freeze the cookie header from the credential exchange. Ignore subsequent Set-Cookie headers.
  const issuedCookie = cookieHeader();
  const session = await request('/api/auth/session', { headers: { cookie: issuedCookie } });
  requireCondition(session.ok, `Session check returned HTTP ${session.status}.`);
  const { user } = await session.json();
  requireCondition(user?.id === fixture.portalUserId && user.user_type === 'client'
    && user.contactId === fixture.contactId && user.tenant === fixture.tenantId,
  'Credentials did not establish the expected client portal session.');

  const documentPath = `/api/client-portal/documents/${fixture.documentId}/file`;
  const fetchDocument = () => request(documentPath, { headers: { cookie: issuedCookie } });
  const before = await fetchDocument();
  const beforeBytes = Buffer.from(await before.arrayBuffer());
  requireCondition(before.status === 200 && beforeBytes.equals(expected), `Baseline download did not return the expected file (HTTP ${before.status}).`);
  console.log('Before: authenticated portal download returned HTTP 200 and matched the fixture bytes.');

  const deactivation = await request(`/api/v1/contacts/${fixture.contactId}`, {
    method: 'PUT',
    headers: { 'x-api-key': fixture.apiKey, 'x-tenant-id': fixture.tenantId, 'content-type': 'application/json' },
    body: JSON.stringify({ is_inactive: true }),
  });
  requireCondition(deactivation.status === 200, `REST deactivation returned HTTP ${deactivation.status}.`);
  const updated = await deactivation.json();
  requireCondition(updated.data?.contact_name_id === fixture.contactId && updated.data.is_inactive === true,
    'REST did not confirm the fixture contact became inactive.');

  const after = await fetchDocument();
  const afterBytes = Buffer.from(await after.arrayBuffer());
  requireCondition([401, 403].includes(after.status) && !after.headers.has('content-disposition')
    && after.headers.get('content-type')?.includes('application/json') && !afterBytes.includes(expected),
  `The same-session download did not return a clean denial (HTTP ${after.status}).`);
  const denial = JSON.parse(afterBytes.toString('utf8'));
  requireCondition(denial.code === (after.status === 401 ? 'unauthorized' : 'forbidden'),
    'The denied download omitted the expected authorization error.');
  console.log(`After: REST deactivation returned HTTP 200. The same portal session received HTTP ${after.status} without the fixture bytes.`);
}

if (process.argv.length !== 3 || process.argv[2] === '--help') {
  console.log('Usage: node replay-portal-contact-deactivation.mjs <private-fixture.json>');
  process.exitCode = process.argv[2] === '--help' ? 0 : 1;
} else {
  try {
    await replay(process.argv[2]);
  } catch (error) {
    // Network errors and malformed private input can contain sensitive values.
    console.error(error instanceof ReplayError ? error.message : 'Replay could not complete. Check private fixture input and review app availability.');
    process.exitCode = 1;
  }
}
