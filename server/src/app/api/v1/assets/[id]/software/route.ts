/**
 * Asset Software API Routes
 * Path: /api/v1/assets/[id]/software
 *
 * GET - Returns paginated software inventory for an asset
 * PUT - Replaces the whole software list of an asset
 *
 * Query parameters (GET):
 * - page: number (default 1)
 * - limit: number (default 50)
 * - category: SoftwareCategory filter
 * - software_type: SoftwareType filter
 * - search: search term for name/publisher
 * - include_uninstalled: boolean (default false)
 */

import { NextResponse } from 'next/server';
import { getAssetSoftwareForApi, replaceAssetSoftware } from '@alga-psa/assets/actions/softwareActions';
import { assetActionErrorFrom, assetActionErrorMessage } from '@alga-psa/assets/actions/assetActionErrors';
import { readAssetGateForRequest } from 'server/src/lib/api/controllers/assetReadGuard';
import {
  isAuthorizedProjectionFieldReadable,
  reprojectUnderDecision,
} from 'server/src/lib/api/controllers/authorizationKernel';
import {
  ASSET_SOFTWARE_SOURCE,
  ASSET_SOFTWARE_SUMMARY_SOURCE,
} from '@alga-psa/authorization/recordProjectionDescriptors';
import { runWithApiKeyOrSession } from 'server/src/lib/api/middleware/runWithApiKeyOrSession';
import { normalizeSoftwareName } from '@alga-psa/shared/rmm/softwareInventory';
import type {
  AssetSoftwareDisplayItem,
  AssetSoftwareSummary,
  ReplaceAssetSoftwareItem,
  ReplaceAssetSoftwareResult,
  SoftwareCategory,
  SoftwareType,
} from '@alga-psa/types';

const SOFTWARE_CATEGORIES = new Set<string>([
  'Browser',
  'Productivity',
  'Development',
  'Security',
  'Communication',
  'Creative',
  'Runtime',
  'Driver',
]);

const SOFTWARE_TYPES = new Set<string>(['application', 'driver', 'update', 'system']);

function parsePositiveIntParam(
  value: string | null,
  name: string,
  defaultValue: number,
  maxValue?: number,
): { value: number } | { error: string } {
  if (value === null || value === '') {
    return { value: defaultValue };
  }
  if (!/^\d+$/.test(value)) {
    return { error: `${name} must be a positive integer` };
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return { error: `${name} must be a positive integer` };
  }
  if (maxValue !== undefined && parsed > maxValue) {
    return { error: `${name} must be between 1 and ${maxValue}` };
  }
  return { value: parsed };
}

function parseBooleanParam(value: string | null, name: string, defaultValue: boolean): { value: boolean } | { error: string } {
  if (value === null || value === '') {
    return { value: defaultValue };
  }
  if (value === 'true') {
    return { value: true };
  }
  if (value === 'false') {
    return { value: false };
  }
  return { error: `${name} must be true or false` };
}

function assetActionErrorResponse(value: unknown): NextResponse | null {
  const expectedError = assetActionErrorFrom(value);
  if (!expectedError) {
    return null;
  }

  const message = assetActionErrorMessage(expectedError);
  const status = 'permissionError' in expectedError
    ? 403
    : message.startsWith('Asset not found')
      ? 404
      : 400;

  return NextResponse.json({ error: message }, { status });
}

function countBy<T>(rows: readonly AssetSoftwareDisplayItem[], key: (row: AssetSoftwareDisplayItem) => T): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of rows) {
    const value = key(row);
    const name = value == null || value === '' ? 'Uncategorized' : String(value);
    counts[name] = (counts[name] ?? 0) + 1;
  }
  return counts;
}

function summarizeVisibleSoftware(
  rows: readonly AssetSoftwareDisplayItem[],
  readable: (field: string) => boolean,
): Record<string, any> {
  const hasVisibleRows = rows.length > 0;
  const currentReadable = !hasVisibleRows || readable('is_current');
  const currentRows = currentReadable ? rows.filter((row) => row.is_current === true) : [];
  const categoryReadable = currentReadable && (!hasVisibleRows || readable('category'));
  const typeReadable = currentReadable && (!hasVisibleRows || readable('software_type'));
  const securityReadable = currentReadable && (!hasVisibleRows || readable('is_security_relevant'));
  const managedReadable = currentReadable && (!hasVisibleRows || readable('is_managed'));
  const firstSeenReadable = currentReadable && (!hasVisibleRows || readable('first_seen_at'));
  const byType: Record<SoftwareType, number> = {
    application: 0,
    driver: 0,
    update: 0,
    system: 0,
  };
  if (typeReadable) {
    for (const row of currentRows) {
      if (row.software_type in byType) byType[row.software_type] += 1;
    }
  }

  const recentSince = Date.now() - 30 * 24 * 60 * 60 * 1000;
  const recentlyInstalled = firstSeenReadable
    ? currentRows.filter((row) => {
      const firstSeen = new Date(row.first_seen_at).getTime();
      return Number.isFinite(firstSeen) && firstSeen >= recentSince;
    }).length
    : null;

  return {
    total_installed: currentReadable ? currentRows.length : null,
    by_category: categoryReadable ? countBy(currentRows, (row) => row.category) : null,
    by_type: typeReadable ? byType : null,
    security_software_count: securityReadable
      ? currentRows.filter((row) => row.is_security_relevant).length
      : null,
    managed_software_count: managedReadable
      ? currentRows.filter((row) => row.is_managed).length
      : null,
    recently_installed_count: recentlyInstalled,
  };
}

/**
 * Ceiling on one full-replace payload, above the few thousand titles a
 * workstation reports. The sync behind it is batched (one read of the asset's
 * rows, chunked catalog lookups, one insert per 500, one UPDATE per distinct
 * patch), so this is a guard against an unbounded body rather than a
 * throughput limit; the DB-backed test writes a payload of this size.
 */
const SOFTWARE_REPLACE_MAX_ITEMS = 5000;

/** DB column widths for the three text fields a caller can set. */
const SOFTWARE_NAME_MAX = 500;
const SOFTWARE_PUBLISHER_MAX = 255;
const SOFTWARE_VERSION_MAX = 100;

const CALENDAR_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True only for a real calendar date: 2026-02-30 and 2026-13-01 are rejected. */
function isCalendarDate(value: string): boolean {
  const match = CALENDAR_DATE.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function optionalText(
  value: unknown,
  field: string,
  maxLength: number,
): { value: string | null | undefined } | { error: string } {
  if (value === undefined) return { value: undefined };
  if (value === null) return { value: null };
  if (typeof value !== 'string') return { error: `${field} must be a string or null` };
  if (value.length > maxLength) return { error: `${field} must be at most ${maxLength} characters` };
  return { value };
}

/**
 * Validates a full-replace body completely BEFORE anything is written: a bad
 * item never leaves the list half-applied, and no malformed value reaches the
 * database as a 500. An absent field keeps the stored value, an explicit null
 * clears it, and an empty `software` array is valid (it uninstalls everything).
 */
function parseReplaceBody(body: unknown): { items: ReplaceAssetSoftwareItem[] } | { error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Request body must be a JSON object with a software array' };
  }
  const software = (body as { software?: unknown }).software;
  if (!Array.isArray(software)) {
    return { error: 'software must be an array' };
  }
  if (software.length > SOFTWARE_REPLACE_MAX_ITEMS) {
    return { error: `software must contain at most ${SOFTWARE_REPLACE_MAX_ITEMS} items` };
  }

  const items: ReplaceAssetSoftwareItem[] = [];
  for (let index = 0; index < software.length; index += 1) {
    const raw = software[index];
    const at = `software[${index}]`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { error: `${at} must be an object` };
    }
    const entry = raw as Record<string, unknown>;

    if (typeof entry.name !== 'string' || entry.name.trim() === '') {
      return { error: `${at}.name is required` };
    }
    if (entry.name.length > SOFTWARE_NAME_MAX) {
      return { error: `${at}.name must be at most ${SOFTWARE_NAME_MAX} characters` };
    }
    // The catalog matches on the normalized name; a title that normalizes away
    // (punctuation or non-Latin script only) would merge unrelated software
    // into one catalog row.
    if (normalizeSoftwareName(entry.name) === '') {
      return { error: `${at}.name must contain letters, digits, '.', '+' or '-'` };
    }

    const publisher = optionalText(entry.publisher, `${at}.publisher`, SOFTWARE_PUBLISHER_MAX);
    if ('error' in publisher) return { error: publisher.error };
    const version = optionalText(entry.version, `${at}.version`, SOFTWARE_VERSION_MAX);
    if ('error' in version) return { error: version.error };

    let installDate: string | null | undefined;
    if (entry.install_date !== undefined) {
      if (entry.install_date === null) {
        installDate = null;
      } else if (typeof entry.install_date !== 'string' || !isCalendarDate(entry.install_date)) {
        return { error: `${at}.install_date must be a YYYY-MM-DD calendar date or null` };
      } else {
        installDate = entry.install_date;
      }
    }

    let sizeBytes: number | null | undefined;
    if (entry.size_bytes !== undefined) {
      if (entry.size_bytes === null) {
        sizeBytes = null;
      } else if (typeof entry.size_bytes !== 'number' || !Number.isSafeInteger(entry.size_bytes) || entry.size_bytes < 0) {
        return { error: `${at}.size_bytes must be a non-negative integer or null` };
      } else {
        sizeBytes = entry.size_bytes;
      }
    }

    const item: ReplaceAssetSoftwareItem = { name: entry.name };
    if (publisher.value !== undefined) item.publisher = publisher.value;
    if (version.value !== undefined) item.version = version.value;
    if (installDate !== undefined) item.install_date = installDate;
    if (sizeBytes !== undefined) item.size_bytes = sizeBytes;
    items.push(item);
  }

  return { items };
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    if (!id) {
      return NextResponse.json({ error: 'Missing asset ID' }, { status: 400 });
    }

    const { projection: assetGate, denied } = await readAssetGateForRequest(request, id);
    if (denied) return denied;

    const url = new URL(request.url);
    const pageParam = parsePositiveIntParam(url.searchParams.get('page'), 'page', 1);
    if ('error' in pageParam) {
      return NextResponse.json({ error: pageParam.error }, { status: 400 });
    }
    const limitParam = parsePositiveIntParam(url.searchParams.get('limit'), 'limit', 50, 100);
    if ('error' in limitParam) {
      return NextResponse.json({ error: limitParam.error }, { status: 400 });
    }

    const categoryParam = url.searchParams.get('category');
    if (categoryParam && !SOFTWARE_CATEGORIES.has(categoryParam)) {
      return NextResponse.json({ error: 'category is not valid' }, { status: 400 });
    }
    const softwareTypeParam = url.searchParams.get('software_type');
    if (softwareTypeParam && !SOFTWARE_TYPES.has(softwareTypeParam)) {
      return NextResponse.json({ error: 'software_type is not valid' }, { status: 400 });
    }

    const includeUninstalledParam = parseBooleanParam(url.searchParams.get('include_uninstalled'), 'include_uninstalled', false);
    if ('error' in includeUninstalledParam) {
      return NextResponse.json({ error: includeUninstalledParam.error }, { status: 400 });
    }

    const page = pageParam.value;
    const limit = limitParam.value;
    const category = categoryParam as SoftwareCategory | null;
    const software_type = softwareTypeParam as SoftwareType | null;
    const search = url.searchParams.get('search') || undefined;
    const include_uninstalled = includeUninstalledParam.value;

    // Authorization precedes data loading; project the complete candidate set
    // before any predicate, pagination, or summary can observe hidden rows.
    const rawRows = await runWithApiKeyOrSession(request, () => getAssetSoftwareForApi(id));
    const softwareError = assetActionErrorResponse(rawRows);
    if (softwareError) return softwareError;
    const projectedRows = reprojectUnderDecision(
      assetGate,
      rawRows as AssetSoftwareDisplayItem[],
      ASSET_SOFTWARE_SOURCE,
    ) as Array<Partial<AssetSoftwareDisplayItem> & { software_id: string }>;
    const fieldReadable = (field: string) => isAuthorizedProjectionFieldReadable(
      assetGate, field, ASSET_SOFTWARE_SOURCE,
    );

    const term = search?.trim().toLocaleLowerCase();
    const searchableFields = (['name', 'publisher'] as const).filter(fieldReadable);
    let visibleRows = projectedRows.filter((row) => {
      if (!include_uninstalled && (!fieldReadable('is_current') || row.is_current !== true)) return false;
      if (category && (!fieldReadable('category') || row.category !== category)) return false;
      if (software_type && (!fieldReadable('software_type') || row.software_type !== software_type)) return false;
      if (term) {
        const matches = searchableFields.some((field) =>
          typeof row[field] === 'string' && row[field]!.toLocaleLowerCase().includes(term),
        );
        if (!matches) return false;
      }
      return true;
    });

    visibleRows = visibleRows.sort((left, right) => {
      const leftName = fieldReadable('name') && typeof left.name === 'string' ? left.name.toLocaleLowerCase() : left.software_id;
      const rightName = fieldReadable('name') && typeof right.name === 'string' ? right.name.toLocaleLowerCase() : right.software_id;
      return leftName.localeCompare(rightName);
    });

    const total = visibleRows.length;
    const data = visibleRows.slice((page - 1) * limit, page * limit);
    const rawSummary = summarizeVisibleSoftware(projectedRows as AssetSoftwareDisplayItem[], fieldReadable);
    const summary = reprojectUnderDecision(assetGate, rawSummary, ASSET_SOFTWARE_SUMMARY_SOURCE);

    return NextResponse.json({
      data,
      summary,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
      _links: {
        self: { href: `/api/v1/assets/${id}/software` },
        asset: { href: `/api/v1/assets/${id}` },
        fleetSearch: { href: `/api/v1/software/search` },
      },
    });
  } catch (error) {
    console.error('Failed to get asset software:', error);
    return NextResponse.json(
      { error: 'Failed to get software inventory' },
      { status: 500 }
    );
  }
}

/**
 * Full replacement of an asset's software list. Titles absent from the body are
 * marked uninstalled (their history is kept), an empty array uninstalls
 * everything, and two items that resolve to the same catalog identity (same
 * normalized name + publisher) collapse with the LAST one winning.
 *
 * On an asset linked to an RMM (rmm_provider set) the provider's next sync runs
 * this same replacement from the device's own list, so manual changes may be
 * overwritten at that point.
 */
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    if (!id) {
      return NextResponse.json({ error: 'Missing asset ID' }, { status: 400 });
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: 'Request body must be valid JSON' }, { status: 400 });
    }

    const parsed = parseReplaceBody(body);
    if ('error' in parsed) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }

    const { projection: assetGate, denied } = await readAssetGateForRequest(request, id);
    if (denied) return denied;

    const result = await runWithApiKeyOrSession(request, () => replaceAssetSoftware(id, parsed.items));
    const writeError = assetActionErrorResponse(result);
    if (writeError) return writeError;

    // The counts describe is_current rows, so a reader who may not see that
    // field is not told how many there are — the same rule the GET summary uses.
    const stats = result as ReplaceAssetSoftwareResult;
    const countsReadable = isAuthorizedProjectionFieldReadable(assetGate, 'is_current', ASSET_SOFTWARE_SOURCE);
    const data = reprojectUnderDecision(
      assetGate,
      {
        installed: countsReadable ? stats.installed : null,
        uninstalled: countsReadable ? stats.uninstalled : null,
        total_current: countsReadable ? stats.total_current : null,
      },
      ASSET_SOFTWARE_SUMMARY_SOURCE,
    );
    if (!data) {
      return NextResponse.json({ error: 'Asset not found' }, { status: 404 });
    }

    return NextResponse.json({
      data,
      message: 'Software inventory replaced',
      _links: {
        self: { href: `/api/v1/assets/${id}/software` },
        asset: { href: `/api/v1/assets/${id}` },
        fleetSearch: { href: `/api/v1/software/search` },
      },
    });
  } catch (error) {
    console.error('Failed to replace asset software:', error);
    if (error instanceof Error && error.message === 'Asset not found') {
      return NextResponse.json({ error: 'Asset not found' }, { status: 404 });
    }
    return NextResponse.json(
      { error: 'Failed to replace software inventory' },
      { status: 500 }
    );
  }
}

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
