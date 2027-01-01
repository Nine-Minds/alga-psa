import { NextRequest, NextResponse } from 'next/server';
import { ZodError } from 'zod';
import { ApiBaseController } from './ApiBaseController';
import { InventoryService } from '../services/InventoryService';
import { runWithApiContext } from '../middleware/apiWriteOrigin';
import { hasPermission } from '../../auth/rbac';
import { resolveAssetAuthorizationRecords } from '@alga-psa/assets/lib/assetReadAuthorization';
import { projectApiResourceRead, type AuthorizedProjection } from './authorizationKernel';
import type {
  InventoryLookupAssetAuthorizer,
  InventoryLookupAssetSummary,
} from '../services/InventoryService';
import {
  createPaginatedResponse,
  createSuccessResponse,
  handleApiError,
  NotFoundError,
  ValidationError,
  type AuthenticatedApiRequest,
} from '../middleware/apiMiddleware';
import {
  inventoryAdjustmentSchema,
  inventoryCountListQuerySchema,
  inventoryCountRecordSchema,
  inventoryCountStartSchema,
  inventoryIdParamsSchema,
  inventoryLookupQuerySchema,
  inventoryPoLineAddSchema,
  inventoryPoLineReceiveSchema,
  inventoryPoLineUpdateSchema,
  inventoryPurchaseOrderCreateSchema,
  inventoryPurchaseOrderListQuerySchema,
  inventoryReceiptSchema,
  inventoryStockListQuerySchema,
  inventoryTransferListQuerySchema,
  inventoryUnitListQuerySchema,
  inventoryVendorBillCreateSchema,
  inventoryVendorBillFromPoSchema,
  inventoryVendorBillListQuerySchema,
  inventoryVendorBillStatusSchema,
  inventoryVendorCreateSchema,
  inventoryVendorListQuerySchema,
  inventoryVendorProductUpsertSchema,
  inventoryVendorUpdateSchema,
} from '../schemas/inventorySchemas';

export type InventoryApiResource = 'inventory' | 'purchase_order' | 'cycle_count' | 'stock_transfer' | 'vendor' | 'vendor_bill';

export class ApiInventoryController extends ApiBaseController {
  private inventoryService: InventoryService;

  constructor(resource: InventoryApiResource = 'inventory') {
    const inventoryService = new InventoryService();
    super(inventoryService, {
      resource,
      permissions: {
        create: 'create',
        read: 'read',
        list: 'read',
        update: 'update',
        delete: 'delete',
      },
    });
    this.inventoryService = inventoryService;
  }

  private execute(
    action: 'create' | 'read' | 'update' | 'delete',
    handler: (request: AuthenticatedApiRequest) => Promise<NextResponse>,
  ) {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);
        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, action);
          return handler(apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  private async routeId(
    req: AuthenticatedApiRequest,
    key: 'unitId' | 'sessionId' | 'poId' | 'lineId' | 'transferId' | 'vendorId' | 'serviceId' | 'billId',
  ): Promise<string> {
    try {
      const params = await req.params;
      const parsed = inventoryIdParamsSchema.parse(params ?? {});
      const id = parsed[key];
      if (!id) throw new ValidationError(`${key} is required`);
      return id;
    } catch (error) {
      if (error instanceof ZodError) throw new ValidationError('Invalid route parameter', error.issues);
      throw error;
    }
  }

  /**
   * Scanned assets are only visible to callers with `asset:read` that also pass
   * the asset record-level authorization. The permission check short-circuits so
   * callers without it never trigger per-row work.
   */
  private buildAssetLookupAuthorizer(request: AuthenticatedApiRequest): InventoryLookupAssetAuthorizer {
    const { user, tenant, apiKeyId } = request.context;
    return async (trx, authorizationRecords, responseSummaries) => {
      const summariesByAssetId = new Map(responseSummaries.map((summary) => [summary.asset_id, summary]));
      if (authorizationRecords.length === 0 || !(await hasPermission(user, 'asset', 'read', trx))) {
        return [];
      }
      // Authorization context comes from the unprojected record. The summary is
      // a separate response shape and gets projected under that same decision.
      const records = await resolveAssetAuthorizationRecords(trx, tenant, authorizationRecords as any);
      // Serialized rows are the redacted projections (hidden fields omitted, hidden derived values null), never the scan rows.
      const readable: AuthorizedProjection<InventoryLookupAssetSummary>[] = [];
      // LEVERAGE: pattern authorize-records-one-by-one — per-row kernel calls; a batch authorizeResources would remove N kernel round trips.
      for (const asset of authorizationRecords) {
        const recordContext = records.get(asset.asset_id);
        const summary = summariesByAssetId.get(asset.asset_id);
        if (!recordContext || !summary) continue;
        const projection = await projectApiResourceRead({ knex: trx, tenant, user, apiKeyId, kind: 'asset', record: summary, recordContext });
        if (projection) {
          readable.push(projection);
        }
      }
      return readable;
    };
  }

  lookup() {
    return this.execute('read', async (request) => {
      const query = this.validateQuery(request, inventoryLookupQuerySchema);
      const result = await this.inventoryService.lookup(
        query.code,
        request.context,
        this.buildAssetLookupAuthorizer(request),
      );
      return createSuccessResponse(result, 200, undefined, request);
    });
  }

  listStock() {
    return this.execute('read', async (request) => {
      const query = this.validateQuery(request, inventoryStockListQuerySchema);
      const result = await this.inventoryService.listStock(query, request.context);
      const { page, limit, ...filters } = query;
      return createPaginatedResponse(result.data, result.total, page, limit, { filters }, request);
    });
  }

  listLocations() {
    return this.execute('read', async (request) => createSuccessResponse(
      await this.inventoryService.listLocations(request.context),
      200,
      undefined,
      request,
    ));
  }

  listUnits() {
    return this.execute('read', async (request) => {
      const query = this.validateQuery(request, inventoryUnitListQuerySchema);
      const result = await this.inventoryService.listUnits(query, request.context);
      const { page, limit, ...filters } = query;
      return createPaginatedResponse(result.data, result.total, page, limit, { filters }, request);
    });
  }

  getUnit() {
    return this.execute('read', async (request) => {
      const unit = await this.inventoryService.getUnit(await this.routeId(request, 'unitId'), request.context);
      if (!unit) throw new NotFoundError('Stock unit not found');
      return createSuccessResponse(unit, 200, undefined, request);
    });
  }

  receiveStock() {
    return this.execute('create', async (request) => {
      const data = await this.validateData(request, inventoryReceiptSchema);
      return createSuccessResponse(
        await this.inventoryService.receiveStock(data, request.context),
        201,
        undefined,
        request,
      );
    });
  }

  adjustStock() {
    return this.execute('update', async (request) => {
      const data = await this.validateData(request, inventoryAdjustmentSchema);
      return createSuccessResponse(
        await this.inventoryService.adjustStock(data, request.context),
        200,
        undefined,
        request,
      );
    });
  }

  listCounts() {
    return this.execute('read', async (request) => {
      const query = this.validateQuery(request, inventoryCountListQuerySchema);
      const result = await this.inventoryService.listCounts(query, request.context);
      const { page, limit, ...filters } = query;
      return createPaginatedResponse(result.data, result.total, page, limit, { filters }, request);
    });
  }

  startCount() {
    return this.execute('create', async (request) => {
      const data = await this.validateData(request, inventoryCountStartSchema);
      return createSuccessResponse(
        await this.inventoryService.startCount(data.location_id, request.context),
        201,
        undefined,
        request,
      );
    });
  }

  getCount() {
    return this.execute('read', async (request) => {
      const count = await this.inventoryService.getCount(await this.routeId(request, 'sessionId'), request.context);
      if (!count) throw new NotFoundError('Count session not found');
      return createSuccessResponse(count, 200, undefined, request);
    });
  }

  recordCount() {
    return this.execute('update', async (request) => {
      const sessionId = await this.routeId(request, 'sessionId');
      const data = await this.validateData(request, inventoryCountRecordSchema);
      return createSuccessResponse(
        await this.inventoryService.recordCount(sessionId, data, request.context),
        200,
        undefined,
        request,
      );
    });
  }

  submitCount() {
    return this.execute('update', async (request) => createSuccessResponse(
      await this.inventoryService.submitCount(await this.routeId(request, 'sessionId'), request.context),
      200,
      undefined,
      request,
    ));
  }

  cancelCount() {
    return this.execute('update', async (request) => createSuccessResponse(
      await this.inventoryService.cancelCount(await this.routeId(request, 'sessionId'), request.context),
      200,
      undefined,
      request,
    ));
  }

  listPurchaseOrders() {
    return this.execute('read', async (request) => {
      const query = this.validateQuery(request, inventoryPurchaseOrderListQuerySchema);
      const result = await this.inventoryService.listPurchaseOrders(query, request.context);
      const { page, limit, ...filters } = query;
      return createPaginatedResponse(result.data, result.total, page, limit, { filters }, request);
    });
  }

  getPurchaseOrder() {
    return this.execute('read', async (request) => {
      const po = await this.inventoryService.getPurchaseOrder(await this.routeId(request, 'poId'), request.context);
      if (!po) throw new NotFoundError('Purchase order not found');
      return createSuccessResponse(po, 200, undefined, request);
    });
  }

  createPurchaseOrder() {
    return this.execute('create', async (request) => {
      const data = await this.validateData(request, inventoryPurchaseOrderCreateSchema);
      const order = await this.inventoryService.createPurchaseOrder(data, request.context);
      return createSuccessResponse(order, 201, undefined, request);
    });
  }

  addPurchaseOrderLine() {
    return this.execute('update', async (request) => {
      const poId = await this.routeId(request, 'poId');
      const data = await this.validateData(request, inventoryPoLineAddSchema);
      const order = await this.inventoryService.addPurchaseOrderLine(poId, data, request.context);
      return createSuccessResponse(order, 201, undefined, request);
    });
  }

  updatePurchaseOrderLine() {
    return this.execute('update', async (request) => {
      const poId = await this.routeId(request, 'poId');
      const lineId = await this.routeId(request, 'lineId');
      const data = await this.validateData(request, inventoryPoLineUpdateSchema);
      const order = await this.inventoryService.updatePurchaseOrderLine(poId, lineId, data, request.context);
      return createSuccessResponse(order, 200, undefined, request);
    });
  }

  removePurchaseOrderLine() {
    return this.execute('update', async (request) => {
      const poId = await this.routeId(request, 'poId');
      const lineId = await this.routeId(request, 'lineId');
      const order = await this.inventoryService.removePurchaseOrderLine(poId, lineId, request.context);
      return createSuccessResponse(order, 200, undefined, request);
    });
  }

  submitPurchaseOrder() {
    return this.execute('update', async (request) => {
      const poId = await this.routeId(request, 'poId');
      const order = await this.inventoryService.submitPurchaseOrder(poId, request.context);
      return createSuccessResponse(order, 200, undefined, request);
    });
  }

  cancelPurchaseOrder() {
    return this.execute('update', async (request) => {
      const poId = await this.routeId(request, 'poId');
      const order = await this.inventoryService.cancelPurchaseOrder(poId, request.context);
      return createSuccessResponse(order, 200, undefined, request);
    });
  }

  deletePurchaseOrder() {
    return this.execute('delete', async (request) => {
      const poId = await this.routeId(request, 'poId');
      await this.inventoryService.deletePurchaseOrder(poId, request.context);
      return new NextResponse(null, { status: 204 });
    });
  }

  receivePurchaseOrderLine() {
    return this.execute('update', async (request) => {
      const [poId, lineId] = await Promise.all([
        this.routeId(request, 'poId'),
        this.routeId(request, 'lineId'),
      ]);
      const data = await this.validateData(request, inventoryPoLineReceiveSchema);
      return createSuccessResponse(
        await this.inventoryService.receivePurchaseOrderLine(poId, lineId, data, request.context),
        200,
        undefined,
        request,
      );
    });
  }

  listVendorBills() {
    return this.execute('read', async (request) => {
      const query = this.validateQuery(request, inventoryVendorBillListQuerySchema);
      const result = await this.inventoryService.listVendorBills(query, request.context);
      const { page, limit, ...filters } = query;
      return createPaginatedResponse(result.data, result.total, page, limit, { filters }, request);
    });
  }

  getVendorBill() {
    return this.execute('read', async (request) => createSuccessResponse(
      await this.inventoryService.getVendorBill(await this.routeId(request, 'billId'), request.context),
      200,
      undefined,
      request,
    ));
  }

  createVendorBill() {
    return this.execute('create', async (request) => {
      const input = await this.validateData(request, inventoryVendorBillCreateSchema);
      return createSuccessResponse(
        await this.inventoryService.createVendorBill(input, request.context), 201, undefined, request,
      );
    });
  }

  createVendorBillFromPo() {
    return this.execute('create', async (request) => {
      const poId = await this.routeId(request, 'poId');
      const input = await this.validateData(request, inventoryVendorBillFromPoSchema);
      return createSuccessResponse(
        await this.inventoryService.createVendorBillFromPo(poId, input, request.context), 201, undefined, request,
      );
    });
  }

  setVendorBillStatus() {
    return this.execute('update', async (request) => {
      const billId = await this.routeId(request, 'billId');
      const { status } = await this.validateData(request, inventoryVendorBillStatusSchema);
      return createSuccessResponse(
        await this.inventoryService.setVendorBillStatus(billId, status, request.context), 200, undefined, request,
      );
    });
  }

  getVendorBillAging() {
    return this.execute('read', async (request) => createSuccessResponse(
      await this.inventoryService.getVendorBillAging(request.context), 200, undefined, request,
    ));
  }

  listTransfers() {
    return this.execute('read', async (request) => {
      const query = this.validateQuery(request, inventoryTransferListQuerySchema);
      const result = await this.inventoryService.listTransfers(query, request.context);
      const { page, limit, ...filters } = query;
      return createPaginatedResponse(result.data, result.total, page, limit, { filters }, request);
    });
  }

  receiveTransfer() {
    return this.execute('update', async (request) => createSuccessResponse(
      await this.inventoryService.receiveTransfer(await this.routeId(request, 'transferId'), request.context),
      200,
      undefined,
      request,
    ));
  }

  listVendors() {
    return this.execute('read', async (request) => {
      const query = this.validateQuery(request, inventoryVendorListQuerySchema);
      const result = await this.inventoryService.listVendors(query, request.context);
      const { page, limit, ...filters } = query;
      return createPaginatedResponse(result.data, result.total, page, limit, { filters }, request);
    });
  }

  getVendor() {
    return this.execute('read', async (request) => {
      const vendor = await this.inventoryService.getVendor(await this.routeId(request, 'vendorId'), request.context);
      if (!vendor) throw new NotFoundError('Vendor not found');
      return createSuccessResponse(vendor, 200, undefined, request);
    });
  }

  createVendor() {
    return this.execute('create', async (request) => {
      const data = await this.validateData(request, inventoryVendorCreateSchema);
      return createSuccessResponse(await this.inventoryService.createVendor(data, request.context), 201, undefined, request);
    });
  }

  updateVendor() {
    return this.execute('update', async (request) => {
      const vendorId = await this.routeId(request, 'vendorId');
      const data = await this.validateData(request, inventoryVendorUpdateSchema);
      return createSuccessResponse(await this.inventoryService.updateVendor(vendorId, data, request.context), 200, undefined, request);
    });
  }

  deactivateVendor() {
    return this.execute('update', async (request) => createSuccessResponse(
      await this.inventoryService.deactivateVendor(await this.routeId(request, 'vendorId'), request.context),
      200,
      undefined,
      request,
    ));
  }

  listVendorProducts() {
    return this.execute('read', async (request) => createSuccessResponse(
      await this.inventoryService.listVendorProducts(await this.routeId(request, 'vendorId'), request.context),
      200,
      undefined,
      request,
    ));
  }

  upsertVendorProduct() {
    return this.execute('update', async (request) => {
      const [vendorId, serviceId] = await Promise.all([
        this.routeId(request, 'vendorId'),
        this.routeId(request, 'serviceId'),
      ]);
      const data = await this.validateData(request, inventoryVendorProductUpsertSchema);
      return createSuccessResponse(
        await this.inventoryService.upsertVendorProduct(vendorId, serviceId, data, request.context),
        200,
        undefined,
        request,
      );
    });
  }

  deleteVendorProduct() {
    return this.execute('update', async (request) => {
      const [vendorId, serviceId] = await Promise.all([
        this.routeId(request, 'vendorId'),
        this.routeId(request, 'serviceId'),
      ]);
      return createSuccessResponse(
        await this.inventoryService.deleteVendorProduct(vendorId, serviceId, request.context),
        200,
        undefined,
        request,
      );
    });
  }
}
