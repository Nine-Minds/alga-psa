#!/usr/bin/env node
import assert from 'node:assert/strict';
import test from 'node:test';
import { compareShape } from './check-citus-shape.mjs';

const manifest = {
  tables: { tenants: 'distributed', countries: 'reference', settings: 'local', vectors: 'distributed' },
  differences: { settings: { fresh: 'distributed' }, vectors: { fresh: null, withoutVector: true } },
};
const fresh = { tenants: 'distributed', countries: 'reference', settings: 'distributed' };

test('T001 reports mismatches and missing tables in both directions', () => {
  assert.deepEqual(compareShape(manifest, { tenants: 'local', settings: 'distributed', extra: 'local' }), [
    'countries: expected reference, found absent',
    'extra: local, missing from manifest',
    'tenants: expected distributed, found local',
  ]);
});

test('T001 accepts only the declared fresh shape for the installed extensions', () => {
  assert.deepEqual(compareShape(manifest, fresh), []);
  assert.deepEqual(compareShape(manifest, { ...fresh, vectors: 'distributed' }, true), []);
  assert.deepEqual(compareShape(manifest, fresh, true), ['vectors: expected distributed, found absent']);
  assert.deepEqual(compareShape(manifest, { ...fresh, vectors: 'local' }), ['vectors: local, expected absent']);
});
