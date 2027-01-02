import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import knex from 'knex';
import { describe, expect, it } from 'vitest';
import {
  countReadableServiceRequests,
  selectReadableServiceRequests,
} from '@alga-psa/authorization/serviceRequestReadAuthorization';
import { tenantDb } from '@alga-psa/db';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import { countSearchMatches, countSearchMatchesByType, runSearchPage, runSearchTypeaheadQuery } from '@alga-psa/search/query';
import { prepareServiceRequestSearchAccess } from '../../../../packages/search/src/serviceRequestSearchAccess';
import { flattenJsonbPayload } from '../../../../packages/search/src/normalize';

const connection = process.env.SERVICE_REQUEST_CITUS_URL;
const migration = createRequire(import.meta.url)('../../../migrations/20261226120200_add_service_request_search_answer_projection.cjs');

describe.skipIf(!connection)('service request search projection on distributed Citus', () => {
  it('matches permitted live content while excluding hidden terms and malformed index rows on worker shards', async () => {
    const schema = `sr_search_${randomUUID().replaceAll('-', '')}`;
    const db = knex({ client: 'pg', connection, searchPath: [schema, 'public'], pool: { min: 0, max: 1 } });
    try {
      await db.schema.createSchema(schema);
      // The isolated migration coordinator is disposable. These extensions are shared by its test schemas.
      await db.raw('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
      const { rows: [existing] } = await db.raw("SELECT to_regprocedure('public.process_large_lexemes(text)') AS fn");
      if (!existing.fn) {
        await db.raw(`CREATE FUNCTION public.process_large_lexemes(value text) RETURNS tsvector
          LANGUAGE sql IMMUTABLE AS $$ SELECT to_tsvector('english', value) $$`);
      }
      await migration.up(db);
      const answer = {
        '10': 'tenth', '1': 'first', options: [false, 8, ['a\u00a0b', 'data:image/png;base64,QUJD!', 'next answer']],
        api_token: { answer: 'never indexed' }, public: 'permitted',
      };
      const { rows: [{ payload, body }] } = await db.raw(
        'SELECT payload, public.search_service_request_answers(payload) AS body FROM (VALUES (?::jsonb)) AS fixture(payload)',
        [JSON.stringify(answer)],
      );
      expect(body).toBe(flattenJsonbPayload(payload));
      await db.raw(`CREATE TABLE service_request_submissions (
        tenant uuid NOT NULL, submission_id uuid NOT NULL, definition_id uuid NOT NULL, client_id uuid NOT NULL, contact_id uuid,
        requester_user_id uuid, submitted_by_user_id uuid, request_name text, submitted_payload jsonb,
        created_at timestamptz, updated_at timestamptz, PRIMARY KEY (tenant, submission_id)
      )`);
      await db.raw(`CREATE TABLE app_search_index (
        tenant uuid NOT NULL, object_type text NOT NULL, object_id text NOT NULL,
        parent_type text, parent_id text, title text NOT NULL, subtitle text, body text, url text NOT NULL,
        metadata jsonb NOT NULL DEFAULT '{}', visible_to_user_ids uuid[] DEFAULT '{}',
        visible_to_roles text[] DEFAULT '{}', is_internal_only boolean DEFAULT false,
        is_private boolean DEFAULT false, client_scope_id uuid, required_permission text,
        search_vector tsvector, source_updated_at timestamptz,
        PRIMARY KEY (tenant, object_type, object_id)
      )`);
      for (const table of ['service_request_submissions', 'app_search_index']) {
        await db.raw("SELECT create_distributed_table(?::regclass, 'tenant')", [table]);
        const { rows: [placement] } = await db.raw(`
          SELECT count(*)::int AS count
          FROM pg_dist_shard s JOIN pg_dist_placement p USING (shardid)
          JOIN pg_dist_node n USING (groupid)
          WHERE s.logicalrelid = ?::regclass AND n.groupid > 0
        `, [table]);
        expect(placement.count).toBeGreaterThan(1);
      }
      const tenant = randomUUID();
      const definitionId = randomUUID();
      const client = randomUUID();
      const contact = randomUUID();
      const userId = randomUUID();
      const id = randomUUID();
      const denied = randomUUID();
      const stale = randomUUID();
      const timestamp = '2026-12-21T12:00:00.000Z';
      const type = 'service_request_submission' as const;
      await db('service_request_submissions').insert([id, denied].map(submission_id => ({
        tenant, submission_id, definition_id: definitionId, client_id: client, contact_id: submission_id === id ? contact : randomUUID(), request_name: 'confidentialtitle',
        submitted_payload: { public: 'permittedanswer', private: 'confidentialanswer' }, updated_at: timestamp,
      })));
      await db('app_search_index').insert([id, denied, stale].map(object_id => ({
        tenant, object_type: type, object_id, client_scope_id: client, title: 'confidentialtitle',
        body: 'confidentialanswer', url: '/msp/service-requests', source_updated_at: timestamp,
        search_vector: db.raw("to_tsvector('english', 'confidentialtitle permittedanswer confidentialanswer')"),
      })));
      const scope = {
        tenant, subject: { tenant, userId, userType: 'client' }, requestCache: new RequestLocalAuthorizationCache(),
        contactVisibility: {
          clientId: client, contactId: contact, isClientAdmin: false, visibilityGroupIds: [], visibleBoardIds: null,
          ticketScope: 'client', effectiveTicketScope: 'client', effectiveServiceRequestScope: 'contact',
        } as const,
      };
      const admission = { userId, tenant, permissions: ['service_request:read'], isInternal: false, clientAccess: { mode: 'scoped' as const, clientIds: [client] } };
      const unrestricted = await prepareServiceRequestSearchAccess(db, { ...scope, rules: [] }, [client]);
      const input = { knex: db, tenant, query: 'confidentialtitle', allowedTypes: [type], limit: 2 };
      const unredactedPage = await runSearchPage({ ...input, acl: { ...admission, serviceRequestSearch: unrestricted } });
      expect(unredactedPage.hits.map(hit => hit.id)).toEqual([id]);
      expect(unredactedPage.hits[0]?.url).toBe(`/msp/service-requests/${definitionId}?submissionId=${id}`);
      const serviceRequestSearch = await prepareServiceRequestSearchAccess(db, {
        ...scope,
        rules: [{
          id: 'redact', resource: type, action: 'read', constraintKey: 'hide_sensitive_fields',
          redactedFields: ['request_name', 'submitted_payload.private'],
        }],
      }, [client]);
      const projected = (query: string) => ({ ...input, query, acl: { ...admission, serviceRequestSearch } });
      const page = await runSearchPage(projected('permittedanswer'));
      expect(page.hits).toEqual([expect.objectContaining({ id, title: 'Service request', snippet: '<mark>permittedanswer</mark>' })]);
      expect(page.countsByType).toEqual({ [type]: 1 });
      expect((await runSearchTypeaheadQuery(projected('permittedanswer'))).map(hit => hit.id)).toEqual([id]);
      for (const term of ['confidentialtitle', 'confidentialanswer']) {
        expect(await runSearchPage(projected(term))).toEqual({ hits: [], countsByType: {} });
        expect(await countSearchMatches(projected(term))).toBe(0);
        expect(await countSearchMatchesByType(projected(term))).toEqual({});
        expect(await runSearchTypeaheadQuery(projected(term))).toEqual([]);
      }
      // Exercise the shared read fallback on worker shards. Newest candidates
      // are denied by the JS own rule and span a timestamp cursor boundary.
      await db.raw(`
        INSERT INTO service_request_submissions (
          tenant, submission_id, definition_id, client_id, contact_id, requester_user_id, submitted_by_user_id, request_name, created_at
        )
        SELECT ?::uuid, ('00000000-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid, ?::uuid, ?::uuid, ?::uuid, ?::uuid,
          CASE WHEN n > 3 THEN ?::uuid ELSE NULL END,
          n::text, ?::timestamptz + n * interval '1 microsecond'
        FROM generate_series(1, 80) n
      `, [tenant, definitionId, client, contact, userId, randomUUID(), timestamp]);
      const readScope = {
        ...scope,
        rules: [{
          id: 'fallback', resource: type, action: 'read', constraintKey: 'uncompiled_test_constraint',
          templateKey: 'own' as const, redactedFields: ['request_name'],
        }],
      };
      const source = () => tenantDb(db, tenant).table('service_request_submissions as submission')
        .where('submission.client_id', client).whereNotNull('submission.created_at');
      expect(await countReadableServiceRequests(db, readScope, source())).toBe(3);
      const recent = await selectReadableServiceRequests(db, readScope, source(), {
        columns: ['submission.submission_id', 'submission.client_id', 'submission.contact_id',
          'submission.requester_user_id', 'submission.submitted_by_user_id', 'submission.request_name'],
        newestFirst: true,
        limit: 3,
      });
      expect(recent.map(row => row.submission_id)).toEqual([
        '00000000-0000-0000-0000-000000000003',
        '00000000-0000-0000-0000-000000000002',
        '00000000-0000-0000-0000-000000000001',
      ]);
      for (const row of recent) expect(row).not.toHaveProperty('request_name');
    } finally {
      await db.schema.dropSchemaIfExists(schema, true);
      await db.destroy();
    }
  });
});
