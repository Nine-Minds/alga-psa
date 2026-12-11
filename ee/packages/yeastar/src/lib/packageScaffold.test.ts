import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as lib from './index';

const repoRoot = path.resolve(__dirname, '../../../../..');

describe('ee-yeastar package scaffold', () => {
  it('T011: lib exports the provider-state functions and route constants', () => {
    expect(typeof lib.getYeastarProviderState).toBe('function');
    expect(typeof lib.activateYeastarProvider).toBe('function');
    expect(typeof lib.deactivateYeastarProvider).toBe('function');
    expect(typeof lib.setYeastarAutoCreateTickets).toBe('function');
    expect(typeof lib.extensionForUser).toBe('function');
    expect(typeof lib.userForExtension).toBe('function');
    expect(lib.YEASTAR_ROUTE_SEGMENTS).toBeDefined();
    expect(lib.YEASTAR_API_BASE).toBe('/api/telephony/yeastar');
  });

  it('T011: next.config aliases @alga-psa/ee-yeastar to the package on EE and the stub on CE', () => {
    const nextConfig = fs.readFileSync(path.join(repoRoot, 'server/next.config.mjs'), 'utf8');
    expect(nextConfig).toContain("'@alga-psa/ee-yeastar': isEE ? '../ee/packages/yeastar/src/index.ts' : '../packages/ee/src/index.ts'");
    expect(nextConfig).toContain('../ee/packages/yeastar/src');
    expect(nextConfig).toContain("path.join(__dirname, '../packages/ee/src')");
  });

  it('T011: tsconfig paths carry @alga-psa/ee-yeastar and @alga-psa/ee-yeastar/*', () => {
    const tsconfig = fs.readFileSync(path.join(repoRoot, 'server/tsconfig.json'), 'utf8');
    expect(tsconfig).toContain('"@alga-psa/ee-yeastar"');
    expect(tsconfig).toContain('"@alga-psa/ee-yeastar/*"');
    expect(tsconfig).toContain('../ee/packages/yeastar/src/index.ts');
  });

  it('T011: the default entry keeps the route handler out of the client graph', () => {
    const index = fs.readFileSync(path.join(__dirname, 'index.ts'), 'utf8');
    expect(index).not.toContain('./routes/eventsHandler');
    const server = fs.readFileSync(path.join(__dirname, 'server.ts'), 'utf8');
    expect(server).toContain("export * from './routes/eventsHandler';");
  });
});
