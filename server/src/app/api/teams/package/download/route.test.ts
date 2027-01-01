// @vitest-environment node
import sharp from 'sharp';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import unbrandedManifest from '../../../../../../../packages/integrations/src/actions/integrations/__fixtures__/teamsUnbrandedManifest.json';
import { inspectTeamsAppPackage, readZip } from '../../../../../../../packages/emulators/msgraph/src/teamsAppPackage';

const { getStatus, getIcons } = vi.hoisted(() => ({ getStatus: vi.fn(), getIcons: vi.fn() }));

vi.mock('@alga-psa/ee-microsoft-teams/lib/actions/integrations/teamsPackageActions', () => ({
  getTeamsAppPackageStatus: getStatus,
}));
vi.mock('@alga-psa/ee-microsoft-teams/lib/actions/integrations/teamsBrandingActions', () => ({
  getTeamsAppPackageIcons: getIcons,
}));

import { GET } from '@alga-psa/ee-microsoft-teams/app/api/teams/package/download/route';
import { buildTeamsBrandingIcons, hashTeamsBrandingImage } from '@alga-psa/ee-microsoft-teams/lib/teams/teamsBrandingIcons';

async function rawPixels(png: Buffer) {
  return hashTeamsBrandingImage(await sharp(png).ensureAlpha().raw().toBuffer());
}

describe('GET /api/teams/package/download', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getStatus.mockResolvedValue({ success: true, package: { manifest: unbrandedManifest, fileName: 'alga-psa-teams-t1.zip' } });
    getIcons.mockResolvedValue(null);
  });

  it('gives the AlgaPSA package without custom icons', async () => {
    const response = await GET();

    expect(response.headers.get('Content-Disposition')).toBe('attachment; filename="alga-psa-teams-t1.zip"');
    const zip = Buffer.from(await response.arrayBuffer());
    const files = readZip(zip);
    expect([...files.keys()]).toEqual(['manifest.json', 'color.png', 'outline.png']);
    expect(JSON.parse(files.get('manifest.json')!.toString())).toEqual(unbrandedManifest);

    const source = 'public/images/avatar-purple-big.png';
    const drawn = (size: number) =>
      sharp(source).resize(size, size, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
    expect(await rawPixels(files.get('color.png')!)).toBe(await rawPixels(await drawn(192)));
    expect(await rawPixels(files.get('outline.png')!)).toBe(await rawPixels(await drawn(32)));
  });

  it('puts the custom icons in the package, and the package passes the upload checks', async () => {
    const icons = await buildTeamsBrandingIcons(
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><path d="M32 4 L60 60 L4 60 Z" fill="#cc2233"/></svg>')
    );
    getIcons.mockResolvedValue(icons);

    const app = inspectTeamsAppPackage(Buffer.from(await (await GET()).arrayBuffer()));

    expect(app.color.sha256).toBe(hashTeamsBrandingImage(icons.color));
    expect(app.outline).toMatchObject({ sha256: hashTeamsBrandingImage(icons.outline), whiteOnTransparent: true });
  });

  it('does not build a package for a user who may not manage Teams', async () => {
    getStatus.mockResolvedValue({ success: false, error: 'Forbidden' });

    expect((await GET()).status).toBe(403);
    expect(getIcons).not.toHaveBeenCalled();
  });
});
