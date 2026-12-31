import archiver from 'archiver';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { EmulatorHost } from '@alga-psa/emulator-host';
import msgraph from '../src/index';

let host: EmulatorHost;
let control: string;

const manifest = {
  id: 'teams-app-1',
  version: '1.2.0',
  name: { short: 'Contoso IT Desk', full: 'Contoso IT Desk for Microsoft Teams' },
  description: { short: 'Short', full: 'Full' },
  icons: { color: 'color.png', outline: 'outline.png' },
  accentColor: '#123ABC',
  bots: [{ botId: 'bot-1' }],
};

const square = (size: number, body: string) =>
  sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}">${body}</svg>`)).png().toBuffer();
const color = (size = 192) => square(size, '<circle cx="50%" cy="50%" r="40%" fill="#cc2233"/>');
const outline = (fill = '#ffffff') => square(32, `<circle cx="16" cy="16" r="10" fill="${fill}"/>`);

async function zip(files: Record<string, Buffer | string>): Promise<string> {
  const archive = archiver('zip', { zlib: { level: 9 } });
  const chunks: Buffer[] = [];
  archive.on('data', (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise((resolve, reject) => archive.on('end', resolve).on('error', reject));
  for (const [name, content] of Object.entries(files)) archive.append(content, { name });
  await archive.finalize();
  await done;
  return Buffer.concat(chunks).toString('base64');
}

async function pack(overrides: Record<string, unknown> = {}, icons: { color?: Buffer; outline?: Buffer } = {}) {
  return zip({
    'manifest.json': JSON.stringify({ ...manifest, ...overrides }),
    'color.png': icons.color ?? (await color()),
    'outline.png': icons.outline ?? (await outline()),
  });
}

async function install(zipBase64: string, tenantId?: string) {
  const response = await fetch(`${control}/control/msgraph/actions/install-teams-app`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ zipBase64, tenantId }),
  });
  return { status: response.status, ...(await response.json()) };
}

const installed = async () =>
  (await (await fetch(`${control}/control/msgraph/state/teams-apps`)).json()).result as Array<Record<string, any>>;

beforeAll(async () => {
  host = new EmulatorHost({ emulators: [msgraph], controlPort: 0, ports: { msgraph: 0 } });
  control = `http://127.0.0.1:${(await host.start()).controlPort}`;
});
afterEach(() => host.reset('msgraph'));
afterAll(() => host.stop());

describe('Teams app upload', () => {
  it('shows the name, color and icons Teams would show', async () => {
    expect(await install(await pack())).toMatchObject({ status: 200, ok: true });

    expect(await installed()).toEqual([
      expect.objectContaining({
        id: 'teams-app-1',
        version: '1.2.0',
        nameShort: 'Contoso IT Desk',
        nameFull: 'Contoso IT Desk for Microsoft Teams',
        accentColor: '#123ABC',
        botId: 'bot-1',
        uploads: 1,
        color: { width: 192, height: 192, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
        outline: expect.objectContaining({ width: 32, height: 32, whiteOnTransparent: true }),
      }),
    ]);
  });

  it('reports an outline in another color but accepts it', async () => {
    expect((await install(await pack({}, { outline: await outline('#8a4dea') }))).ok).toBe(true);
    expect((await installed())[0].outline.whiteOnTransparent).toBe(false);
  });

  it('updates the same app only to a higher version', async () => {
    await install(await pack());
    const same = await install(await pack({ accentColor: '#000000' }));
    expect(same).toMatchObject({ status: 422, error: expect.stringContaining('version 1.2.0 is not higher') });

    expect((await install(await pack({ version: '1.2.10', accentColor: '#000000' }))).ok).toBe(true);
    expect((await install(await pack({ version: '1.2.9' }))).status).toBe(422);
    expect(await installed()).toEqual([expect.objectContaining({ version: '1.2.10', accentColor: '#000000', uploads: 2 })]);
  });

  it('keeps the uploads of two Microsoft tenants apart', async () => {
    await install(await pack(), 'ms-tenant-a');
    await install(await pack({ name: { short: 'Fabrikam', full: 'Fabrikam' } }), 'ms-tenant-b');
    expect((await installed()).map((app) => [app.tenantId, app.nameShort])).toEqual([
      ['ms-tenant-a', 'Contoso IT Desk'],
      ['ms-tenant-b', 'Fabrikam'],
    ]);
  });

  it('refuses what is over a Microsoft limit and names every problem', async () => {
    const result = await install(
      await pack(
        {
          version: '1.2',
          name: { short: 'x'.repeat(31), full: 'x'.repeat(101) },
          description: { short: 'x'.repeat(81), full: 'x'.repeat(4001) },
          accentColor: 'red',
        },
        { color: await color(96) }
      )
    );
    expect(result.status).toBe(422);
    for (const problem of [
      'name.short is longer than 30',
      'name.full is longer than 100',
      'description.short is longer than 80',
      'description.full is longer than 4000',
      'accentColor',
      'version',
      'the color icon is 96x96',
    ]) {
      expect(result.error).toContain(problem);
    }
    expect(await installed()).toEqual([]);
  });

  it('refuses a package without its files and a file that is not a zip', async () => {
    const empty = await install(await zip({ 'readme.txt': 'nothing' }));
    expect(empty.error).toMatch(/manifest\.json is missing.*color icon is missing.*outline icon is missing/);
    expect(await install(Buffer.from('not a zip archive, only text').toString('base64'))).toMatchObject({ status: 422 });
  });
});
