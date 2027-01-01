import { describe, expect, it } from 'vitest';
import { MspManagerUploadError } from './mspManagerUpload';
import { SNIPEIT_EXPORT_FILES, validateSnipeItFiles } from './snipeItUpload';

describe('validateSnipeItFiles', () => {
  it('accepts the full 18-file Snipe-IT pull set (reference data, hardware, licenses and stock) and normalizes case', () => {
    const input = SNIPEIT_EXPORT_FILES.map((name) => ({ name: name.toUpperCase(), size: 512 }));
    const validated = validateSnipeItFiles(input);
    expect(validated).toHaveLength(18);
    expect(validated.map((f) => f.name)).toEqual([...SNIPEIT_EXPORT_FILES]);
  });

  it('accepts a partial set containing hardware.json', () => {
    const validated = validateSnipeItFiles([
      { name: 'companies.json', size: 100 },
      { name: 'hardware.json', size: 200 },
    ]);
    expect(validated).toEqual([
      { name: 'companies.json', size: 100 },
      { name: 'hardware.json', size: 200 },
    ]);
  });

  it('rejects sets missing hardware.json, unknown names, duplicates, and empty files', () => {
    expect(() => validateSnipeItFiles([{ name: 'companies.json', size: 100 }])).toThrow(MspManagerUploadError);
    expect(() => validateSnipeItFiles([{ name: 'hardware.json', size: 100 }, { name: 'evil.json', size: 50 }])).toThrow(MspManagerUploadError);
    expect(() => validateSnipeItFiles([{ name: 'hardware.json', size: 100 }, { name: 'HARDWARE.JSON', size: 100 }])).toThrow(MspManagerUploadError);
    expect(() => validateSnipeItFiles([{ name: 'hardware.json', size: 0 }])).toThrow(MspManagerUploadError);
  });
});
