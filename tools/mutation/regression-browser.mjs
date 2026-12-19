import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { build } from 'esbuild';

export const browserCases = [{
  id: 'discovery-shows-wrong-confirmation',
  lane: 'browser-component',
  file: 'server/public/locales/en/client-portal.json',
  before: '"title": "Check Your Email"',
  after: '"title": "Find Your Organization"',
  reference: ['e2e-tests/tests/portal-discovery.spec.ts'],
}, {
  id: 'discovery-keeps-stale-address',
  lane: 'browser-component',
  file: 'packages/client-portal/src/components/auth/ClientPortalTenantDiscovery.tsx',
  before: "setEmail('');",
  after: 'setEmail(email);',
  reference: ['e2e-tests/tests/portal-discovery.spec.ts'],
}];

// Run the existing restart journey in Chromium against the production React
// component. The mail action is a local success stub. This is one component
// probe, not an independent production build or an audit of either edition.
export async function runBrowser({ root, output, reference }) {
  const bundle = await build({
    bundle: true, write: false, tsconfig: path.join(root, 'tsconfig.base.json'), jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    stdin: { loader: 'tsx', resolveDir: root, contents: `
      import { createRoot } from 'react-dom/client';
      import Discovery from './packages/client-portal/src/components/auth/ClientPortalTenantDiscovery';
      import i18next from 'i18next';
      import { initReactI18next } from 'react-i18next';
      import portal from './server/public/locales/en/client-portal.json';
      i18next.use(initReactI18next).init({
        lng: 'en', resources: { en: { 'client-portal': portal } },
      });
      createRoot(document.getElementById('root')).render(
        <Discovery requestLoginLinks={async () => ({ success: true })} />
      );
    ` },
  });
  const server = createServer((req, res) => {
    if (req.url === '/component.js') {
      res.setHeader('Content-Type', 'application/javascript');
      res.end(bundle.outputFiles[0].contents);
    } else if (req.url.startsWith('/auth/client-portal/signin?')) {
      res.setHeader('Content-Type', 'text/html');
      res.end('<!DOCTYPE html><div id="root"></div><script src="/component.js"></script>');
    } else {
      res.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const config = path.join(output, 'playwright.config.cjs');
    writeFileSync(config, 'module.exports = ' + JSON.stringify({
      testDir: path.join(root, 'e2e-tests/tests'), timeout: 15_000, expect: { timeout: 3000 },
      retries: 0, workers: 1, outputDir: path.join(output, 'playwright'),
      use: { baseURL: 'http://127.0.0.1:' + server.address().port },
      reporter: [['json', { outputFile: path.join(output, 'results.json') }]],
    }));
    const cli = createRequire(import.meta.url).resolve('@playwright/test/cli');
    const child = spawn(process.execPath, [cli, 'test', '--config', config, '--grep',
      'unknown email receives generic confirmation and can restart discovery', ...reference],
    { cwd: root, stdio: 'inherit', timeout: 60_000 });
    const [code] = await once(child, 'exit');
    return code;
  } finally {
    server.close();
  }
}
