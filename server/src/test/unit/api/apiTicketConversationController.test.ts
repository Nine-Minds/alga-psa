import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import {
  CONVERSATION_ERROR_CODES, ConversationError, type ConversationErrorCode,
} from '@alga-psa/conversations/server';

const state = vi.hoisted(() => ({ open: true }));

vi.mock('@alga-psa/db', () => ({ getConnection: async () => ({}) }));
vi.mock('@alga-psa/conversations/server', async (load) => ({
  ...(await load<typeof import('@alga-psa/conversations/server')>()),
  isTicketConversationsOpen: async () => state.open,
}));
vi.mock('@/lib/api/middleware/apiMiddleware', async (load) => {
  const actual = await load<typeof import('@/lib/api/middleware/apiMiddleware')>();
  return {
    ...actual,
    withApiKeyAuth: () => (handler: (req: any) => Promise<Response>) => async (req: any) => {
      try {
        req.context = {
          tenant: '11111111-1111-4111-8111-111111111111',
          userId: '22222222-2222-4222-8222-222222222222',
          apiKeyId: '33333333-3333-4333-8333-333333333333',
          principal: { kind: 'user', userId: '22222222-2222-4222-8222-222222222222', userType: 'internal' },
          user: { user_type: 'internal' },
        };
        return await handler(req);
      } catch (error) {
        return actual.handleApiError(error);
      }
    },
  };
});
vi.mock('@/lib/api/middleware/apiWriteOrigin', () => ({
  runWithApiContext: (_auth: unknown, work: () => Promise<Response>) => work(),
}));

import { withTicketConversationCapability } from '@/lib/api/controllers/ApiTicketConversationController';

const EXPECTED_HTTP_BY_CODE: Record<ConversationErrorCode, { status: number; apiCode: string }> = {
  CONVERSATION_UNAVAILABLE: { status: 404, apiCode: 'NOT_FOUND' },
  CONVERSATION_NOT_FOUND: { status: 404, apiCode: 'NOT_FOUND' },
  CONVERSATION_NOT_SUPPORTED: { status: 404, apiCode: 'NOT_FOUND' },
  CONVERSATION_PARENT_NOT_FOUND: { status: 404, apiCode: 'NOT_FOUND' },
  CONVERSATION_FORBIDDEN: { status: 403, apiCode: 'FORBIDDEN' },
  CONVERSATION_AUDIENCE_NOT_ALLOWED: { status: 403, apiCode: 'FORBIDDEN' },
  CONVERSATION_OPERATION_CONFLICT: { status: 409, apiCode: 'CONFLICT' },
  CONVERSATION_KIND_UNAVAILABLE: { status: 400, apiCode: 'VALIDATION_ERROR' },
  CONVERSATION_MENTION_NOT_ALLOWED: { status: 400, apiCode: 'VALIDATION_ERROR' },
  INVALID_CONVERSATION: { status: 400, apiCode: 'VALIDATION_ERROR' },
  INVALID_CONVERSATION_MESSAGE: { status: 400, apiCode: 'VALIDATION_ERROR' },
  INVALID_CONVERSATION_DRAFT: { status: 400, apiCode: 'VALIDATION_ERROR' },
  CONVERSATION_DRAFT_CONFLICT: { status: 409, apiCode: 'CONFLICT' },
  CONVERSATION_DRAFT_FILES_UNSUPPORTED: { status: 400, apiCode: 'VALIDATION_ERROR' },
  CONVERSATION_DRAFT_COMMENT_NOT_FOUND: { status: 404, apiCode: 'NOT_FOUND' },
};

describe('ApiTicketConversationController error mapping', () => {
  it('maps every ConversationErrorCode (including draft errors) to its HTTP status without leaking 404 details', async () => {
    for (const code of CONVERSATION_ERROR_CODES) {
      const route = withTicketConversationCapability(
        'serve',
        { parse: (input) => input as { id: string } },
        async () => {
          throw new ConversationError(code);
        },
      );
      const response = await route(
        new NextRequest('http://localhost/api/v1/tickets/44444444-4444-4444-8444-444444444444/conversations'),
        { params: Promise.resolve({ id: '44444444-4444-4444-8444-444444444444' }) },
      );
      const body = await response.json();
      expect(response.status, code).toBe(EXPECTED_HTTP_BY_CODE[code].status);
      expect(body.error.code, code).toBe(EXPECTED_HTTP_BY_CODE[code].apiCode);
      if (EXPECTED_HTTP_BY_CODE[code].status === 404) {
        expect(body.error.message, code).toBe('Resource not found');
      }
    }
  });
});
