import { describe, expect, it, vi } from "vitest";
import knex from "knex";
import { tenantDb } from "@alga-psa/db";
import {
  findServicesWithForeignPrimaryPrice,
  joinEffectiveServicePrice,
} from "./joinEffectiveServicePrice";
import { joinPriceBookCreatedCatalogItems } from "../../catalog/publishedPriceBookRows";

function createServicePriceQueryStub(rows: Array<Record<string, unknown>>) {
  const calls = {
    whereRaw: [] as string[],
    whereIn: [] as Array<{ col: string; values: unknown[] }>,
    where: [] as Array<{ col: string; opOrVal: unknown; val?: unknown }>,
    orderBy: [] as Array<{ col: string; dir: string }>,
  };
  const query: any = {
    whereRaw: vi.fn((sql: string) => {
      calls.whereRaw.push(sql);
      return query;
    }),
    whereIn: vi.fn((col: string, values: unknown[]) => {
      calls.whereIn.push({ col, values });
      return query;
    }),
    where: vi.fn((col: string, opOrVal: unknown, val?: unknown) => {
      calls.where.push({ col, opOrVal, val });
      return query;
    }),
    select: vi.fn().mockReturnThis(),
    orderBy: vi.fn((col: string, dir: string) => {
      calls.orderBy.push({ col, dir });
      return query;
    }),
    then: (resolve: (value: unknown) => unknown, reject?: (err: unknown) => unknown) =>
      Promise.resolve(rows).then(resolve, reject),
  };
  return { query, calls };
}

describe("joinEffectiveServicePrice / findServicesWithForeignPrimaryPrice", () => {
  it("short-circuits without querying when serviceIds is empty", async () => {
    const db = { table: vi.fn() } as any;
    const result = await findServicesWithForeignPrimaryPrice({
      db,
      serviceIds: [],
      asOf: "2026-06-01",
      currency: "USD",
    });
    expect(result.size).toBe(0);
    expect(db.table).not.toHaveBeenCalled();
  });

  it("identifies foreign-primary services using latest row per currency without NOT EXISTS subqueries", async () => {
    // Rows arrive ordered by effective_date desc, created_at desc from SQL.
    const { query, calls } = createServicePriceQueryStub([
      // svc-active-cad: latest CAD row has display_order 0 -> foreign primary
      { service_id: "svc-active-cad", currency_code: "CAD", effective_date: "2026-05-01", display_order: 0 },
      // svc-demoted-cad: newer CAD row demoted CAD away from primary (display_order 1), older was 0
      { service_id: "svc-demoted-cad", currency_code: "CAD", effective_date: "2026-05-15", display_order: 1 },
      { service_id: "svc-demoted-cad", currency_code: "CAD", effective_date: "2026-01-01", display_order: 0 },
      // svc-demoted-cad-but-eur-primary: CAD was demoted, EUR is primary
      { service_id: "svc-multi", currency_code: "CAD", effective_date: "2026-05-15", display_order: 1 },
      { service_id: "svc-multi", currency_code: "EUR", effective_date: "2026-05-15", display_order: 0 },
    ]);

    const db = { table: vi.fn(() => query) } as any;
    const result = await findServicesWithForeignPrimaryPrice({
      db,
      serviceIds: ["svc-active-cad", "svc-demoted-cad", "svc-multi", "svc-active-cad"],
      asOf: "2026-06-01",
      currency: "USD",
    });

    expect(db.table).toHaveBeenCalledWith("service_prices as sp");
    expect(calls.whereIn).toEqual([
      { col: "sp.service_id", values: ["svc-active-cad", "svc-demoted-cad", "svc-multi"] },
    ]);
    expect(calls.where).toContainEqual({ col: "sp.currency_code", opOrVal: "<>", val: "USD" });
    expect(calls.where).toContainEqual({ col: "sp.effective_date", opOrVal: "<=", val: "2026-06-01" });
    expect(calls.orderBy).toEqual([
      { col: "sp.effective_date", dir: "desc" },
      { col: "sp.created_at", dir: "desc" },
    ]);
    expect([...result].sort()).toEqual(["svc-active-cad", "svc-multi"]);
  });

  it("joinEffectiveServicePrice filters to published rows via colocated left join without correlated EXISTS", () => {
    const subWhereClauses: Array<{ nulls: string[]; inChecks: Array<{ col: string; vals: unknown[] }> }> = [];
    const subQuery: any = {
      whereRaw: vi.fn().mockReturnThis(),
      where: vi.fn((colOrFn: unknown, opOrVal?: unknown, val?: unknown) => {
        if (typeof colOrFn === "function") {
          const nulls: string[] = [];
          const inChecks: Array<{ col: string; vals: unknown[] }> = [];
          const branch: any = {
            whereNull: (col: string) => {
              nulls.push(col);
              return branch;
            },
            orWhereIn: (col: string, vals: unknown[]) => {
              inChecks.push({ col, vals });
              return branch;
            },
          };
          colOrFn.call(branch);
          subWhereClauses.push({ nulls, inChecks });
        }
        return subQuery;
      }),
    };
    const db = {
      tenantJoin: vi.fn(),
      tenantJoinFirstMatching: vi.fn((q: any, _t: string, _a: string, _l: string, _r: string, opts: any) => {
        opts.where(subQuery, "__esp_source");
        return q;
      }),
    } as any;
    const baseQuery = {} as any;
    const returned = joinEffectiveServicePrice({
      db,
      query: baseQuery,
      catalogExpression: "service_catalog as sc",
      catalogServiceColumn: "sc.service_id",
      asOf: "2026-06-01",
      currency: "USD",
    });
    expect(returned).toBe(baseQuery);
    expect(subQuery.whereRaw).not.toHaveBeenCalled();
    expect(db.tenantJoin).toHaveBeenCalledWith(
      subQuery,
      "catalog_price_books as __esp_book",
      "__esp_source.price_book_id",
      "__esp_book.price_book_id",
      {
        type: "left",
        rootTenantColumn: "__esp_source.tenant",
      },
    );
    expect(subWhereClauses).toEqual([
      {
        nulls: ["__esp_source.price_book_id"],
        inChecks: [{ col: "__esp_book.status", vals: ["scheduled", "superseded"] }],
      },
    ]);
    expect(subQuery.where).toHaveBeenCalledWith("__esp_source.currency_code", "USD");
    expect(subQuery.where).toHaveBeenCalledWith("__esp_source.effective_date", "<=", "2026-06-01");
  });

  it("joinPriceBookCreatedCatalogItems attaches a deduplicated tenant-scoped left join subquery without duplicate select columns", () => {
    const pg = knex({ client: "pg" });
    const db = tenantDb(pg, "00000000-0000-0000-0000-000000000001");
    const query = db.table("service_catalog as sc");
    joinPriceBookCreatedCatalogItems(db, query, "sc.tenant", "sc.service_id");
    const sql = query.toSQL().sql;

    expect(sql).toContain('left join (select distinct "outcome"."tenant", "outcome"."target_entity_id"');
    expect(sql).toContain('"pb_created"."tenant" = "sc"."tenant"');
    expect(sql).toContain('"sc"."service_id" = "pb_created"."target_entity_id"');
    // Must appear exactly once in the derived SELECT list to avoid ambiguous columns.
    expect(sql.match(/select distinct "outcome"\."tenant", "outcome"\."target_entity_id" from/g)).toHaveLength(1);
  });
});
