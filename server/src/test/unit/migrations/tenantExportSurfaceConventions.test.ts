import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AMP_TRANSFER_VERSION, exportDownloadError } from '@/components/settings/migrations/migrationUi';
import { FULL_TRANSFER_MINIMUM_MINOR } from '@alga-psa/jobs/lib/migrations/workspaceBillingSupport';
import {
  AMP_AUXILIARY_TABLES,
  AMP_BILLING_TABLES,
  AMP_ENTITY_TABLES,
  workspaceFields,
} from '@alga-psa/migration-spec';

const EXPORT_COMPONENTS = ['ExportsHome.tsx', 'ExportDetail.tsx', 'NewExportDialog.tsx', 'MigrationsWorkspace.tsx'];

const componentSource = (name: string): string =>
  readFileSync(new URL(`../../../components/settings/migrations/${name}`, import.meta.url), 'utf8');

const localeNames = (): string[] =>
  readdirSync(new URL('../../../../public/locales/', import.meta.url), { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name);

const localeSettings = (locale: string): string =>
  readFileSync(new URL(`../../../../public/locales/${locale}/msp/settings.json`, import.meta.url), 'utf8');

describe('download failure translations (T098)', () => {
  it('localizes every route failure and the unknown-error fallback in every locale', () => {
    const codes = ['EXPORT_EXPIRED', 'IMPORT_EXPORT_PERMISSION_DENIED', 'EXPORT_REQUIRES_SAME_ORIGIN',
      'EXPORT_NOT_FINISHED', 'EXPORT_NOT_FOUND', 'EXPORT_ARTIFACT_UNKNOWN', 'EXPORT_ARTIFACT_NOT_FOUND',
      'EXPORT_ARTIFACT_UNAVAILABLE', 'EXPORT_CANCELLED', 'EXPORT_FAILED', 'EXPORT_DOWNLOAD_FAILED', 'unknown'];
    for (const locale of localeNames()) {
      const settings = JSON.parse(localeSettings(locale));
      for (const code of codes) {
        const key = exportDownloadError(code).key;
        const message = key.split('.').reduce((value, part) => value?.[part], settings);
        expect(typeof message, `${locale}: ${key}`).toBe('string');
        expect(message.length).toBeGreaterThan(0);
        expect(message).not.toContain(code);
      }
    }
  });
});

/** Every id a screen reader, a test or an operator may need to name an element by. */
describe('ids on the export surface (T061)', () => {
  it('gives every interactive element a kebab-case id', () => {
    const kebab = /^[a-z0-9]+(-[a-z0-9]+)*$/;
    const found: string[] = [];
    for (const name of EXPORT_COMPONENTS) {
      const source = componentSource(name);
      for (const match of source.matchAll(/\bid=(?:"([^"]+)"|\{`([^`]+)`\})/g)) {
        // A dynamic segment (the artifact kind) is still part of a kebab name.
        const id = (match[1] ?? match[2]).replace(/\$\{[^}]+\}/g, 'x');
        found.push(id);
        expect(id, `${name}: ${id}`).toMatch(kebab);
      }
    }
    // The export screens have ids at all: a silent regression here would pass.
    expect(found.length).toBeGreaterThan(10);
    expect(found).toContain('tenant-export-new-button');
  });
});

/**
 * An export's record counts name every table of its snapshot. A table without a
 * label renders as raw snake_case beside translated entity names, in every
 * locale, on a screen whose whole purpose is to say what was exported.
 */
describe('every table of a snapshot has a label (T062)', () => {
  it('labels the entity and auxiliary tables in each locale', () => {
    const labelled = [...AMP_ENTITY_TABLES, ...AMP_AUXILIARY_TABLES];
    for (const locale of localeNames()) {
      const entities = JSON.parse(localeSettings(locale)).importExport.migration.entities;
      for (const table of labelled) {
        expect(typeof entities[table], `${locale} is missing importExport.migration.entities.${table}`).toBe('string');
      }
    }
  });

  it('writes a CSV for the auxiliary tables it counts', () => {
    const source = readFileSync(new URL('../../../../../packages/jobs/src/lib/migrations/csvBundle.ts', import.meta.url), 'utf8');
    expect(source).toContain('for (const table of AMP_AUXILIARY_TABLES)');
  });
});

describe('the retired coming-soon copy (T062)', () => {
  it('is gone from every locale', () => {
    for (const locale of localeNames()) {
      const settings = JSON.parse(localeSettings(locale));
      expect(settings.importExport?.export, locale).toBeDefined();
      expect(settings.importExport.export, locale).not.toHaveProperty('comingSoon');
    }
  });

  it('is referenced by no export component', () => {
    for (const name of EXPORT_COMPONENTS) {
      expect(componentSource(name), name).not.toContain('comingSoon');
    }
  });
});

/**
 * The data dictionary is the contract a consumer of a package reads. A field
 * that exists in the spec and not in the dictionary is undocumented interchange.
 */
describe('the data dictionary of the billing domain (T079)', () => {
  const dictionary = readFileSync(
    new URL('../../../../../docs/reference/amp/data-dictionary.md', import.meta.url),
    'utf8'
  );

  it('lists every billing entity', () => {
    for (const entity of AMP_BILLING_TABLES) {
      expect(dictionary, entity).toContain(`\`${entity}\``);
    }
  });

  it('lists every field of every billing entity', () => {
    for (const entity of AMP_BILLING_TABLES) {
      for (const field of Object.keys(workspaceFields(entity))) {
        expect(dictionary, `${entity}.${field}`).toContain(`\`${field}\``);
      }
    }
  });
});

/**
 * The screens tell an admin which AMP version to have checked before a
 * transfer. A number frozen into copy goes stale the next time the format
 * moves, and the operator is then refused at preflight.
 */
describe('the transfer version named in export copy (T080)', () => {
  it('matches the version a full transfer requires', () => {
    expect(AMP_TRANSFER_VERSION).toBe(`2.${FULL_TRANSFER_MINIMUM_MINOR}`);
  });

  it('interpolates the version rather than freezing it into any locale', () => {
    for (const name of EXPORT_COMPONENTS) {
      expect(componentSource(name), name).not.toMatch(/AMP \d+\.\d+/);
    }
    const keys = ['home.description', 'home.empty.amp', 'dialog.formatHelp'];
    for (const locale of localeNames()) {
      const settings = JSON.parse(localeSettings(locale)).importExport.export;
      for (const key of keys) {
        const copy = key.split('.').reduce((value, part) => value?.[part], settings);
        expect(copy, `${locale}: ${key}`).toContain('{{version}}');
        expect(copy, `${locale}: ${key}`).not.toMatch(/AMP[\s\u00a0-]\d+\.\d+/);
      }
    }
  });
});
