import { execFileSync } from 'node:child_process';
import { beforeAll, describe, expect, it } from 'vitest';
import { readProjectActionFlight } from '../e2e/helpers/projectActionFlight';

const projects = [{ project_id: 'allowed-project', project_name: 'Allowed project' }];
const responses = {
  getProjects: projects,
  loadProjectListItemsByIds: { projects, metadata: { projectTags: {} } },
  searchProjectClientsForPicker: { clients: [{ client_id: 'allowed-client', client_name: 'Allowed client' }], total: 1 },
};

describe('Projects browser audit Flight decoding', () => {
  let flight: Record<string, string>;

  beforeAll(() => {
    // The renderer needs React's server export condition. Render in a subprocess
    // so the unit runner keeps its ordinary React condition. No HTTP server is involved.
    const script = `
      const { renderToReadableStream } = require('next/dist/compiled/react-server-dom-turbopack/server.edge');
      async function render(action) {
        const stream = await renderToReadableStream(
          { a: action(), f: [{ unrelated: true }] },
          {},
          { onError: () => 'fixture-error' },
        );
        return new Response(stream).text();
      }
      (async () => {
        const output = {};
        for (const [name, result] of Object.entries(JSON.parse(process.argv[1]))) {
          output[name] = await render(() => Promise.resolve(result));
        }
        output.rejected = await render(() => Promise.reject(new Error('Synthetic action failure')));
        process.stdout.write(JSON.stringify(output));
      })().catch((error) => { console.error(error); process.exitCode = 1; });
    `;
    flight = JSON.parse(execFileSync(process.execPath, ['--conditions=react-server', '-e', script, JSON.stringify(responses)], {
      env: { ...process.env, NODE_ENV: 'development' },
      encoding: 'utf8',
      timeout: 10_000,
    }));
  });

  it.each(Object.entries(responses))('reads the JSON for %s after the development timing row', (name, result) => {
    const body = flight[name];
    const decoded = readProjectActionFlight(body);
    const lines = body.split('\n');
    const root = lines.find((line) => line.startsWith('0:{'));
    if (!root) throw new Error('Development renderer did not emit a root record');
    const reference = JSON.parse(root.slice(2)).a.slice(2);
    const actionRows = lines.filter((line) => line.startsWith(reference + ':'));
    expect(actionRows[0]).toMatch(/^[0-9a-f]+:D/);
    expect(actionRows).toContain(reference + ':' + decoded.serialized);
    expect(decoded).toEqual({ serialized: JSON.stringify(result), result });
  });

  it('rejects a renderer error for the referenced action', () => {
    expect(flight.rejected).toContain('"digest":"fixture-error"');
    expect(() => readProjectActionFlight(flight.rejected)).toThrow('Flight action returned an error record');
  });

  it('rejects timing rows without a matching result, even when another ID has JSON', () => {
    const body = flight.getProjects.split('\n').filter((line) => !line.endsWith(JSON.stringify(projects))).join('\n');
    expect(() => readProjectActionFlight(body + '\nff:[]\n')).toThrow('Missing Flight action JSON result');
  });

  it('rejects a root without an action result reference', () => {
    expect(() => readProjectActionFlight('0:{"f":[]}\n1:[]\n')).toThrow('Missing Flight action result reference');
  });
});
