import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '../../../../../');

const readSource = (relativePath: string) =>
  readFileSync(path.resolve(repoRoot, relativePath), 'utf8');

describe('CE migrated flow kernel contracts', () => {
  it('T028: selected migrated ticket/document/time/asset/billing paths use shared builtin kernel entry points', () => {
    const ticketSource = readSource('packages/tickets/src/actions/ticketActions.ts');
    const documentSource = readSource('packages/documents/src/actions/documentActions.ts');
    const documentAuthorizationSource = readSource('shared/lib/documentAuthorization.ts');
    const timeSource = readSource('packages/scheduling/src/lib/timeEntryDelegationCore.ts');
    const assetSource = readSource('packages/assets/src/actions/assetActions.ts');
    const billingSource = readSource('packages/billing/src/actions/quoteActions.ts');

    expect(ticketSource).toContain('createTicketAuthorizationContext(');
    const ticketAuthorizer = readSource('packages/authorization/src/ticketRecordAuthorization.ts');
    expect(ticketAuthorizer).toContain('BuiltinAuthorizationKernelProvider');
    expect(ticketAuthorizer).toContain('createAuthorizationKernel({');

    // Document authorization is a shared engine (also used by the ticket
    // Documents initial load), so the kernel lives one layer below the action.
    expect(documentSource).toContain("from '@shared/lib/documentAuthorization'");
    expect(documentSource).toContain('authorizeAndRedactDocuments(');
    expect(documentAuthorizationSource).toContain('BuiltinAuthorizationKernelProvider');

    expect(timeSource).toContain('BuiltinAuthorizationKernelProvider');
    expect(timeSource).toContain('createAuthorizationKernel({');
    expect(timeSource).toContain('assertCanActOnBehalf(');

    // Project guards are exercised through the real kernel in
    // packages/projects/src/lib/projectReadAuthorization.subjectScope.test.ts.

    expect(assetSource).toContain('BuiltinAuthorizationKernelProvider');
    expect(assetSource).toContain('createAuthorizationKernel({');

    // Quote actions share one authorizer with the REST and workflow doors.
    expect(billingSource).toContain('createQuoteActionAuthorizer(');
    const quoteAuthorizationSource = readSource('packages/authorization/src/quoteActionAuthorization.ts');
    expect(quoteAuthorizationSource).toContain('BuiltinAuthorizationKernelProvider');
    expect(quoteAuthorizationSource).toContain('createAuthorizationKernel({');
  });
});
