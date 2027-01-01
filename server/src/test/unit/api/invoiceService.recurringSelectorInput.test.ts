import { beforeEach, describe, expect, it, vi } from 'vitest';

import { InvoiceService } from '../../../lib/api/services/InvoiceService';
import { ConflictError, UnprocessableEntityError } from '../../../lib/api/middleware/apiMiddleware';
import {
  NO_ACTIVE_CONTRACT_LINES_MESSAGE_KEY,
  NOTHING_TO_BILL_MESSAGE_KEY,
  RECURRING_PERIODS_NOT_MATERIALIZED_MESSAGE_KEY,
} from '@alga-psa/billing/actions/invoiceGeneration.constants';

const mocks = vi.hoisted(() => ({
  previewInvoiceForSelectionInput: vi.fn(),
  generateInvoiceForSelectionInput: vi.fn(),
  generateInvoiceNumber: vi.fn(),
}));

vi.mock('@alga-psa/billing/actions/invoiceGeneration', () => ({
  previewInvoiceForSelectionInput: mocks.previewInvoiceForSelectionInput,
  generateInvoiceForSelectionInput: mocks.generateInvoiceForSelectionInput,
  generateInvoiceNumber: mocks.generateInvoiceNumber,
}));

describe('InvoiceService recurring selector-input routing', () => {
  const context = { tenant: 'tenant-1', userId: 'user-1' } as any;
  const compatibilityCycleId = '44444444-4444-4444-8444-444444444444';
  const selectorInput = {
    clientId: '11111111-1111-4111-8111-111111111111',
    windowStart: '2025-02-08',
    windowEnd: '2025-03-08',
    executionWindow: {
      kind: 'contract_cadence_window',
      identityKey: 'contract:11111111-1111-4111-8111-111111111111:2025-02-08:2025-03-08',
      cadenceOwner: 'contract',
      clientId: '11111111-1111-4111-8111-111111111111',
      contractId: '22222222-2222-4222-8222-222222222222',
      contractLineId: '33333333-3333-4333-8333-333333333333',
      windowStart: '2025-02-08',
      windowEnd: '2025-03-08',
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('T065: InvoiceService preview path no longer queries client_billing_cycles directly for unbridged contract-cadence requests', async () => {
    const service = new InvoiceService();
    vi.spyOn(service as any, 'validatePermissions').mockResolvedValue(undefined);
    vi.spyOn(service as any, 'getKnex').mockRejectedValue(new Error('getKnex should not be called'));
    mocks.previewInvoiceForSelectionInput.mockResolvedValue({
      success: true,
      data: { invoiceNumber: 'PREVIEW-1' },
    });

    const result = await service.generatePreview({ selector_input: selectorInput }, context);

    expect(mocks.previewInvoiceForSelectionInput).toHaveBeenCalledWith(selectorInput, { consolidateFixedBundles: false });
    expect(result).toEqual({
      success: true,
      data: { invoiceNumber: 'PREVIEW-1' },
    });
  });

  it('T014: API preview service rejects billing_cycle_id compatibility routing and requires canonical selector_input', async () => {
    const service = new InvoiceService();
    vi.spyOn(service as any, 'validatePermissions').mockResolvedValue(undefined);

    mocks.previewInvoiceForSelectionInput.mockResolvedValueOnce({
      success: true,
      data: { invoiceNumber: 'PREVIEW-SELECTOR' },
    });

    const selectorResult = await service.previewInvoice({ selector_input: selectorInput }, context);
    await expect(
      service.previewInvoice({ billing_cycle_id: compatibilityCycleId } as any, context),
    ).rejects.toThrow('Recurring invoice preview requires selector_input.');

    expect(mocks.previewInvoiceForSelectionInput).toHaveBeenCalledWith(selectorInput, { consolidateFixedBundles: false });
    expect(selectorResult).toEqual({
      success: true,
      data: { invoiceNumber: 'PREVIEW-SELECTOR' },
    });
  });

  it('T015: API generation service rejects billing_cycle_id compatibility routing and requires canonical selector_input', async () => {
    const service = new InvoiceService();
    vi.spyOn(service as any, 'validatePermissions').mockResolvedValue(undefined);

    mocks.generateInvoiceForSelectionInput.mockResolvedValueOnce({
      invoice_id: 'invoice-selector-1',
    });

    const selectorResult = await service.generateRecurringInvoice({ selector_input: selectorInput }, context);
    await expect(
      service.generateRecurringInvoice({ billing_cycle_id: compatibilityCycleId } as any, context),
    ).rejects.toThrow('Recurring invoice generate requires selector_input.');

    expect(mocks.generateInvoiceForSelectionInput).toHaveBeenCalledWith(selectorInput);
    expect(selectorResult).toEqual({
      invoice_id: 'invoice-selector-1',
    });
  });

  it.each([
    ['RECURRING_PERIODS_NOT_MATERIALIZED', RECURRING_PERIODS_NOT_MATERIALIZED_MESSAGE_KEY],
    ['NO_ACTIVE_CONTRACT_LINES', NO_ACTIVE_CONTRACT_LINES_MESSAGE_KEY],
    ['NOTHING_TO_BILL', NOTHING_TO_BILL_MESSAGE_KEY],
  ])('API generation answers 409 for the keyed %s refusal whatever its wording', async (_code, messageKey) => {
    const service = new InvoiceService();
    vi.spyOn(service as any, 'validatePermissions').mockResolvedValue(undefined);
    mocks.generateInvoiceForSelectionInput.mockResolvedValueOnce({
      actionError: 'Operator-facing guidance that names no engine sentence.',
      messageKey,
    });

    const error = await service
      .generateRecurringInvoice({ selector_input: selectorInput }, context)
      .catch((caught) => caught);

    expect(error).toBeInstanceOf(ConflictError);
    expect(error.message).toBe('Operator-facing guidance that names no engine sentence.');
  });

  const endedRate = { rate: 'New York Tax 8.875% (US-NY)', rateProblem: 'ended', rateDate: '2024-06-01' };

  it.each([
    ['INVALID_DEFAULT_TAX_RATE', 'INVALID_DEFAULT_TAX_RATE_ENDED', endedRate],
    ['INVALID_DEFAULT_TAX_RATE', 'INVALID_DEFAULT_TAX_RATE', {}],
    ['NO_TAX_RATE', 'NO_TAX_RATE_DEFAULT_ENDED', { region: 'US-NY', date: '2027-01-01', ...endedRate }],
  ])('API generation answers 422 for the %s refusal keyed %s', async (code, key, messageParams) => {
    const service = new InvoiceService();
    vi.spyOn(service as any, 'validatePermissions').mockResolvedValue(undefined);
    mocks.generateInvoiceForSelectionInput.mockResolvedValueOnce({
      actionError: 'Why tax could not be calculated.',
      messageKey: `msp/invoicing:manualInvoices.errors.${key}`,
      messageParams,
    });

    const error = await service
      .generateRecurringInvoice({ selector_input: selectorInput }, context)
      .catch((caught) => caught);

    expect(error).toBeInstanceOf(UnprocessableEntityError);
    expect(error.statusCode).toBe(422);
    expect(error.message).toBe('Why tax could not be calculated.');
    expect(error.details).toEqual({ code, ...messageParams });
  });

  it('API generation does not treat an unrecognized action error as a conflict', async () => {
    const service = new InvoiceService();
    vi.spyOn(service as any, 'validatePermissions').mockResolvedValue(undefined);
    mocks.generateInvoiceForSelectionInput.mockResolvedValueOnce({
      actionError: 'Something unexpected.',
      messageKey: 'msp/invoicing:errors.somethingElse',
    });

    const error = await service
      .generateRecurringInvoice({ selector_input: selectorInput }, context)
      .catch((caught) => caught);

    expect(error).not.toBeInstanceOf(ConflictError);
    expect(error.message).toBe('Something unexpected.');
  });
});
