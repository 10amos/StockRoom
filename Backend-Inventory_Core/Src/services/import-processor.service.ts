import { createHash } from 'node:crypto';
import * as XLSX from 'xlsx';
import type { PoolClient } from 'pg';
import { pgPool } from '../config/db';
import {
  appendMovement,
  type StockStatus,
} from './movement-ledger.service';
import { isValidImei15 } from '../utils/imei';
import { emitStockUpdated } from '../realtime/socket';

export type ImportRowStatus = 'LOADED' | 'CORRECTED' | 'SKIPPED';

const MAX_IMPORT_ROWS = 50_000;
const MAX_UNITS_PER_ROW = 5_000;
const SITE_COLUMN_PREFIX = 'Q_';

interface SiteRecord {
  id: string;
  code: string;
}

interface LocationRecord {
  id: string;
  site_id: string;
  code: string;
  is_default: boolean;
}

interface SiteQuantity {
  site: SiteRecord;
  locationId: string | null;
  quantity: number;
  header: string;
}

interface StockLine extends SiteQuantity {
  stockStatus: StockStatus;
}

interface NormalizedImportRow {
  rawPayload: Record<string, unknown>;
  normalizedPayload: Record<string, unknown>;
  brand: string;
  model: string;
  category: string;
  itemCode: string;
  sku: string;
  variantName: string;
  color: string | null;
  storageCapacity: string | null;
  mrp: number | null;
  serialized: boolean;
  serials: string[];
  stockLines: StockLine[];
  corrections: string[];
}

interface RowResult {
  status: ImportRowStatus;
  reason: string;
  rowKey: string;
  rawPayload: Record<string, unknown>;
  normalizedPayload: Record<string, unknown>;
  itemVariantId: string | null;
  unitId: string | null;
}

interface ProductRecord {
  id: string;
  brand: string;
  model_name: string;
  category: string;
}

interface VariantRecord {
  id: string;
  product_id: string;
  is_serialized: boolean;
  is_active: boolean;
}

export class InvalidImportFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidImportFileError';
  }
}

class SkippedImportRowError extends Error {
  readonly normalizedPayload: Record<string, unknown>;
  rowKey?: string;

  constructor(
    message: string,
    normalizedPayload: Record<string, unknown> = {},
    rowKey?: string,
  ) {
    super(message);
    this.name = 'SkippedImportRowError';
    this.normalizedPayload = normalizedPayload;
    this.rowKey = rowKey;
  }
}

function cleanText(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function headerName(value: unknown): string {
  return cleanText(value)
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function safeJsonValue(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  return value === undefined ? '' : String(value);
}

function getCell(
  headers: string[],
  row: unknown[],
  aliases: string[],
): unknown {
  for (const alias of aliases) {
    const index = headers.indexOf(alias);
    if (index >= 0) return row[index];
  }
  return undefined;
}

function makeRawPayload(
  headers: string[],
  row: unknown[],
): Record<string, unknown> {
  const raw: Record<string, unknown> = {};
  headers.forEach((header, index) => {
    if (header) raw[header] = safeJsonValue(row[index]);
  });
  return raw;
}

function makeRowKey(payload: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function addCorrection(corrections: string[], note: string | null): void {
  if (note && !corrections.includes(note)) corrections.push(note);
}

function titleCase(value: string): string {
  return value
    .toLowerCase()
    .replace(/(^|[\s/&-])[a-z]/g, (match) => match.toUpperCase());
}

function normalizeBrand(raw: string, corrections: string[]): string {
  const compact = cleanText(raw);
  const aliases: Record<string, string> = {
    generi: 'Generic',
    generic: 'Generic',
    volt: 'Volta',
    volta: 'Volta',
  };
  const normalized = aliases[compact.toLowerCase()] ?? titleCase(compact);
  if (normalized !== raw) {
    addCorrection(corrections, `Brand normalized from "${raw}" to "${normalized}"`);
  }
  return normalized;
}

function normalizeCategory(
  raw: string,
  model: string,
  corrections: string[],
): string {
  const compact = cleanText(raw);
  const key = compact.toUpperCase().replace(/[\s_-]+/g, ' ').trim();
  const categories: Record<string, string> = {
    ACCESSORY: 'ACCESSORY',
    ACCESSORIES: 'ACCESSORY',
    ACC: 'ACCESSORY',
    MOBILE: 'MOBILE',
    MOB: 'MOBILE',
    'SMART PHONE': 'MOBILE',
    SMARTPHONE: 'MOBILE',
    LAPTOP: 'LAPTOP',
    LAP: 'LAPTOP',
    TV: 'TELEVISION',
    'LED TV': 'TELEVISION',
    TELEVISION: 'TELEVISION',
  };

  let normalized = categories[key];
  if (!normalized && compact) {
    normalized = titleCase(compact);
  }
  if (!normalized) {
    const modelKey = model.toLowerCase();
    normalized = /\blaptop\b|\bnotebook\b/.test(modelKey)
      ? 'LAPTOP'
      : /\b(tv|television|led)\b/.test(modelKey)
        ? 'TELEVISION'
        : /\b(phone|mobile|smartphone)\b/.test(modelKey)
          ? 'MOBILE'
          : 'ACCESSORY';
    addCorrection(corrections, `Blank category inferred as ${normalized}`);
  } else if (normalized !== raw) {
    addCorrection(corrections, `Category normalized from "${raw}" to "${normalized}"`);
  }
  return normalized;
}

function parseQuantity(rawValue: unknown): {
  quantity: number;
  correction: string | null;
  blank: boolean;
} {
  const raw = cleanText(rawValue);
  if (!raw) return { quantity: 0, correction: null, blank: true };
  const parsed = Number(raw.replace(/[,\s₹]/g, ''));
  if (!Number.isFinite(parsed)) {
    throw new SkippedImportRowError(`Quantity "${raw}" is not numeric`);
  }
  if (parsed < 0) {
    return {
      quantity: 0,
      correction: `Negative quantity ${parsed} was clamped to 0`,
      blank: false,
    };
  }
  const quantity = Math.trunc(parsed);
  if (quantity > MAX_UNITS_PER_ROW) {
    throw new SkippedImportRowError(
      `Quantity ${quantity} exceeds the per-row safety limit of ${MAX_UNITS_PER_ROW}`,
    );
  }
  return {
    quantity,
    correction:
      parsed !== quantity
        ? `Fractional quantity ${parsed} was truncated to ${quantity}`
        : null,
    blank: false,
  };
}

function parseSerializedFlag(value: unknown): boolean | null {
  const normalized = cleanText(value).toUpperCase();
  if (!normalized) return null;
  if (['TRUE', 'YES', 'Y', '1', 'SERIALIZED'].includes(normalized)) return true;
  if (['FALSE', 'NO', 'N', '0', 'NON_SERIALIZED', 'NON-SERIALIZED'].includes(normalized)) {
    return false;
  }
  throw new SkippedImportRowError(`Serialized flag "${normalized}" is not recognized`);
}

function normalizeStockStatus(
  rawValue: unknown,
  corrections: string[],
): StockStatus {
  const raw = cleanText(rawValue);
  const normalized = raw
    ? raw.toUpperCase().replace(/[\s-]+/g, '_')
    : 'SEALED';
  const aliases: Record<string, StockStatus> = {
    AVAILABLE: 'SEALED',
    GOOD: 'SEALED',
    SELLABLE: 'SEALED',
    SEALED: 'SEALED',
    DEMO: 'DEMO',
    DEMONSTRATION: 'DEMO',
    OPENBOX: 'OPEN_BOX',
    OPEN_BOX: 'OPEN_BOX',
    FAULTY: 'FAULTY',
    DAMAGED: 'FAULTY',
    AT_SERVICE_CENTRE: 'AT_SERVICE_CENTRE',
    AT_SERVICE_CENTER: 'AT_SERVICE_CENTRE',
    SERVICE: 'AT_SERVICE_CENTRE',
  };
  const status = aliases[normalized];
  if (!status) {
    throw new SkippedImportRowError(
      raw
        ? `Stock status "${raw}" is not supported`
        : 'Stock status is missing and cannot be normalized',
    );
  }
  if (!raw) {
    addCorrection(corrections, 'Missing status defaulted to SEALED');
  } else if (status !== normalized) {
    addCorrection(corrections, `Status "${raw}" normalized to ${status}`);
  } else if (raw !== status) {
    addCorrection(corrections, `Status "${raw}" normalized to ${status}`);
  }
  return status;
}

function parseMrp(value: unknown, corrections: string[]): number | null {
  const raw = cleanText(value);
  if (!raw) return null;
  const parsed = Number(raw.replace(/[,\s₹]/g, ''));
  if (!Number.isFinite(parsed) || parsed < 0) {
    addCorrection(corrections, `Invalid MRP "${raw}" was ignored`);
    return null;
  }
  return parsed;
}

function parseDemo(
  value: unknown,
  corrections: string[],
): { quantity: number; siteCode: string | null } {
  const raw = cleanText(value);
  if (!raw || /^(0|N|NO|FALSE|NONE)$/i.test(raw)) {
    return { quantity: 0, siteCode: null };
  }
  const siteCode = raw.match(/\bAT\s+([A-Z0-9_-]+)\b/i)?.[1]?.toUpperCase() ?? null;
  const quantityMatch = raw.match(/^\s*(\d+)/);
  const quantity = quantityMatch ? Number(quantityMatch[1]) : 1;
  if (!/^(Y|YES|TRUE|DEMO)$/i.test(raw) && !quantityMatch) {
    addCorrection(corrections, `Unrecognized DEMO indicator "${raw}" treated as one unit`);
  } else {
    addCorrection(corrections, `DEMO indicator "${raw}" normalized to ${quantity} unit(s)`);
  }
  return { quantity, siteCode };
}

function normalizeSerials(value: unknown): string[] {
  return cleanText(value)
    .split(/[\s,;\r\n]+/)
    .map((serial) => serial.trim())
    .filter(Boolean);
}

function resolveLocation(
  site: SiteRecord,
  locationCode: string,
  locations: LocationRecord[],
): string | null {
  if (!locationCode) {
    return (
      locations.find((location) => location.site_id === site.id && location.is_default)?.id ??
      null
    );
  }
  const match = locations.find(
    (location) =>
      location.site_id === site.id &&
      location.code.toUpperCase() === locationCode.toUpperCase(),
  );
  if (!match) {
    throw new SkippedImportRowError(
      `Location "${locationCode}" is not active at site ${site.code}`,
    );
  }
  return match.id;
}

function makeQuantityEntry(
  rawSiteCode: string,
  rawLocationCode: string,
  quantity: number,
  header: string,
  sitesByCode: Map<string, SiteRecord>,
  locations: LocationRecord[],
  corrections: string[],
): SiteQuantity {
  const siteCode = cleanText(rawSiteCode).toUpperCase();
  let site = siteCode ? sitesByCode.get(siteCode) : undefined;
  if (!site && !siteCode && rawLocationCode) {
    const matchingLocations = locations.filter(
      (location) => location.code.toUpperCase() === rawLocationCode.toUpperCase(),
    );
    if (matchingLocations.length === 1) {
      const location = matchingLocations[0];
      site = [...sitesByCode.values()].find((candidate) => candidate.id === location.site_id);
    } else if (matchingLocations.length > 1) {
      throw new SkippedImportRowError(
        `Location "${rawLocationCode}" is ambiguous without a site code`,
      );
    }
  }
  if (!site) {
    throw new SkippedImportRowError(
      siteCode
        ? `Site "${rawSiteCode}" is not active in this company`
        : 'A valid site or site-scoped location is required',
    );
  }
  if (rawSiteCode && rawSiteCode !== site.code) {
    addCorrection(corrections, `Site code "${rawSiteCode}" normalized to ${site.code}`);
  }
  return {
    site,
    locationId: resolveLocation(site, cleanText(rawLocationCode), locations),
    quantity,
    header,
  };
}

function normalizeRow(
  headers: string[],
  row: unknown[],
  sitesByCode: Map<string, SiteRecord>,
  locations: LocationRecord[],
): NormalizedImportRow {
  const rawPayload = makeRawPayload(headers, row);
  const corrections: string[] = [];
  const rawBrand = cleanText(getCell(headers, row, ['BRAND', 'MANUFACTURER']));
  const rawModel = cleanText(getCell(headers, row, ['MODEL', 'MODEL_NAME', 'PRODUCT']));
  if (!rawBrand) throw new SkippedImportRowError('Brand is blank', { source: rawPayload });
  if (!rawModel) throw new SkippedImportRowError('Model is blank', { source: rawPayload });

  const brand = normalizeBrand(rawBrand, corrections);
  if (rawModel !== String(getCell(headers, row, ['MODEL', 'MODEL_NAME', 'PRODUCT']) ?? '')) {
    addCorrection(corrections, `Model whitespace normalized to "${rawModel}"`);
  }
  const category = normalizeCategory(
    cleanText(getCell(headers, row, ['CATEGORY', 'CAT', 'PRODUCT_CATEGORY'])),
    rawModel,
    corrections,
  );
  const explicitItemCode = cleanText(
    getCell(headers, row, ['ITEM_CODE', 'ITEMCODE', 'VARIANT_CODE', 'PRODUCT_CODE']),
  );
  const explicitSku = cleanText(getCell(headers, row, ['SKU', 'VARIANT_SKU']));
  const itemCode = (explicitItemCode || explicitSku).toUpperCase();
  const sku = (explicitSku || itemCode).toUpperCase();
  if (explicitItemCode && itemCode !== explicitItemCode) {
    addCorrection(corrections, `Item code normalized to ${itemCode}`);
  }
  if (explicitSku && sku !== explicitSku) {
    addCorrection(corrections, `SKU normalized to ${sku}`);
  }

  const variantName =
    cleanText(getCell(headers, row, ['VARIANT_NAME', 'VARIANT', 'VARIANT_SPEC'])) ||
    cleanText(getCell(headers, row, ['MODEL', 'MODEL_NAME', 'PRODUCT']));
  const color = cleanText(getCell(headers, row, ['COLOR', 'COLOUR'])) || null;
  const storageCapacity =
    cleanText(getCell(headers, row, ['STORAGE_CAPACITY', 'CAPACITY', 'STORAGE'])) || null;
  const mrp = parseMrp(getCell(headers, row, ['MRP', 'PRICE']), corrections);
  const statusValue = getCell(
    headers,
    row,
    ['STOCK_STATUS', 'STATUS', 'UNIT_STATUS'],
  );
  const baseStatus = normalizeStockStatus(statusValue, corrections);
  const serialValue = getCell(
    headers,
    row,
    ['SERIALS', 'SERIAL_NUMBER', 'SERIAL', 'IMEI', 'IMEI_PRIMARY', 'IMEI_1'],
  );
  const serials = normalizeSerials(serialValue);
  const serializedFlag = parseSerializedFlag(
    getCell(headers, row, ['IS_SERIALIZED', 'SERIALIZED']),
  );
  const serialized =
    serializedFlag ??
    (serials.length > 0 ||
      ['MOBILE', 'LAPTOP', 'TELEVISION'].includes(category.toUpperCase()));
  if (serializedFlag === null && serials.length > 0) {
    addCorrection(corrections, 'Serialized tracking inferred from unit identifiers');
  }

  const siteQuantities: SiteQuantity[] = [];
  const siteCodeValue = cleanText(
    getCell(headers, row, ['SITE_CODE', 'SITE', 'STORE_CODE', 'LOCATION_SITE']),
  );
  const locationCodeValue = cleanText(
    getCell(headers, row, ['LOCATION_CODE', 'LOCATION', 'BIN_CODE']),
  );
  const quantityValue = getCell(headers, row, ['QUANTITY', 'QTY', 'STOCK_QTY', 'COUNT']);
  if (siteCodeValue || quantityValue !== undefined) {
    if (quantityValue === undefined || !cleanText(quantityValue)) {
      throw new SkippedImportRowError('Quantity is blank', { source: rawPayload });
    }
    const parsed = parseQuantity(quantityValue);
    addCorrection(corrections, parsed.correction);
    siteQuantities.push(
      makeQuantityEntry(
        siteCodeValue,
        locationCodeValue,
        parsed.quantity,
        'QUANTITY',
        sitesByCode,
        locations,
        corrections,
      ),
    );
  } else {
    for (const header of headers.filter((value) => value.startsWith(SITE_COLUMN_PREFIX))) {
      const rawQuantity = getCell(headers, row, [header]);
      if (!cleanText(rawQuantity)) continue;
      const parsed = parseQuantity(rawQuantity);
      addCorrection(corrections, parsed.correction);
      const rawSiteCode = header.slice(SITE_COLUMN_PREFIX.length);
      const entry = makeQuantityEntry(
        rawSiteCode,
        locationCodeValue,
        parsed.quantity,
        header,
        sitesByCode,
        locations,
        corrections,
      );
      if (rawSiteCode !== entry.site.code) {
        addCorrection(
          corrections,
          `Legacy site column ${header} mapped to ${entry.site.code}`,
        );
      }
      siteQuantities.push(entry);
    }
  }
  if (siteQuantities.length === 0) {
    throw new SkippedImportRowError(
      'No site quantity was provided',
      { source: rawPayload },
    );
  }
  const totalQuantity = siteQuantities.reduce((sum, entry) => sum + entry.quantity, 0);
  if (totalQuantity === 0 && corrections.length === 0) {
    throw new SkippedImportRowError(
      'The row contains no positive stock quantity',
      { source: rawPayload },
    );
  }
  if (totalQuantity > MAX_UNITS_PER_ROW) {
    throw new SkippedImportRowError(
      `Total quantity exceeds the per-row safety limit of ${MAX_UNITS_PER_ROW}`,
      { source: rawPayload },
    );
  }

  const demo = parseDemo(getCell(headers, row, ['DEMO']), corrections);
  let remainingDemo = demo.quantity;
  const preferredDemoSite =
    (demo.siteCode ? sitesByCode.get(demo.siteCode)?.id : undefined) ??
    siteQuantities[0].site.id;
  if (demo.siteCode && !sitesByCode.has(demo.siteCode)) {
    addCorrection(
      corrections,
      `DEMO site "${demo.siteCode}" was unavailable; assigned to ${siteQuantities[0].site.code}`,
    );
  }

  const stockLines: StockLine[] = [];
  for (const entry of siteQuantities) {
    const demoQuantity =
      baseStatus === 'DEMO'
        ? entry.quantity
        : entry.site.id === preferredDemoSite
          ? Math.min(entry.quantity, remainingDemo)
          : 0;
    if (baseStatus !== 'DEMO') remainingDemo -= demoQuantity;
    if (demoQuantity > 0) {
      stockLines.push({ ...entry, quantity: demoQuantity, stockStatus: 'DEMO' });
    }
    const remainingQuantity = entry.quantity - demoQuantity;
    if (remainingQuantity > 0) {
      stockLines.push({
        ...entry,
        quantity: remainingQuantity,
        stockStatus: baseStatus,
      });
    }
  }
  if (remainingDemo > 0) {
    addCorrection(
      corrections,
      `DEMO quantity exceeds reported stock by ${remainingDemo}; excess was not loaded`,
    );
  }

  const normalizedPayload: Record<string, unknown> = {
    brand,
    model: rawModel,
    category,
    itemCode: itemCode || null,
    sku: sku || null,
    variantName,
    color,
    storageCapacity,
    mrp,
    serialized,
    serialCount: serials.length,
    serials,
    stockLines: stockLines.map((line) => ({
      siteCode: line.site.code,
      locationId: line.locationId,
      quantity: line.quantity,
      stockStatus: line.stockStatus,
    })),
  };

  return {
    rawPayload: { source: rawPayload },
    normalizedPayload,
    brand,
    model: rawModel,
    category,
    itemCode,
    sku,
    variantName,
    color,
    storageCapacity,
    mrp,
    serialized,
    serials,
    stockLines,
    corrections,
  };
}

function makeGeneratedCode(prefix: string, identity: string): string {
  const slug = identity
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 36);
  const digest = createHash('sha256').update(identity.toLowerCase()).digest('hex').slice(0, 12);
  return `${prefix}-${slug || 'ITEM'}-${digest}`.slice(0, 80);
}

async function getOrCreateVariant(
  client: PoolClient,
  companyId: string,
  row: NormalizedImportRow,
): Promise<{ productId: string; itemVariantId: string }> {
  const productIdentity = `${row.brand}|${row.model}|${row.category}`;
  const productItemCode = makeGeneratedCode('LEGACY-PRODUCT', productIdentity);
  const productSku = makeGeneratedCode('LEGACY-SKU', productIdentity);
  const variantIdentity = `${productIdentity}|${row.variantName}|${row.color ?? ''}|${row.storageCapacity ?? ''}`;
  const variantCode =
    row.itemCode || makeGeneratedCode('LEGACY-ITEM', variantIdentity);
  const variantSku = row.sku || variantCode;

  for (const key of [productItemCode, productSku, variantCode, variantSku]) {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `${companyId}:${key.toUpperCase()}`,
    ]);
  }

  const productResult = await client.query<ProductRecord>(
    `SELECT id, brand, model_name, category
     FROM products
     WHERE company_id = $1 AND (item_code = $2 OR sku = $3)
     FOR UPDATE`,
    [companyId, productItemCode, productSku],
  );
  if (productResult.rows.length > 1) {
    throw new SkippedImportRowError(
      'Generated product identifiers resolve to multiple existing products',
      row.normalizedPayload,
    );
  }

  let product = productResult.rows[0];
  if (
    product &&
    (product.brand.toLowerCase() !== row.brand.toLowerCase() ||
      product.model_name.toLowerCase() !== row.model.toLowerCase() ||
      product.category.toLowerCase() !== row.category.toLowerCase())
  ) {
    throw new SkippedImportRowError(
      'Generated product identity conflicts with existing product details',
      row.normalizedPayload,
    );
  }

  if (!product) {
    const inserted = await client.query<ProductRecord>(
      `INSERT INTO products (
         company_id, item_code, sku, brand, category, model_name, variant_spec, mrp, is_serialized
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id, brand, model_name, category`,
      [
        companyId,
        productItemCode,
        productSku,
        row.brand,
        row.category,
        row.model,
        row.variantName,
        row.mrp,
        row.serialized,
      ],
    );
    product = inserted.rows[0];
  }

  const variantResult = await client.query<VariantRecord>(
    `SELECT id, product_id, is_serialized, is_active
     FROM item_variants
     WHERE company_id = $1 AND (item_code = $2 OR sku = $3)
     FOR UPDATE`,
    [companyId, variantCode, variantSku],
  );
  if (variantResult.rows.length > 1) {
    throw new SkippedImportRowError(
      'Item code and SKU resolve to different existing variants',
      row.normalizedPayload,
    );
  }
  const existingVariant = variantResult.rows[0];
  if (existingVariant) {
    if (existingVariant.product_id !== product.id) {
      throw new SkippedImportRowError(
        'Item code or SKU is already assigned to a different product',
        row.normalizedPayload,
      );
    }
    if (!existingVariant.is_active) {
      throw new SkippedImportRowError(
        'The matching item variant is inactive',
        row.normalizedPayload,
      );
    }
    if (existingVariant.is_serialized !== row.serialized) {
      throw new SkippedImportRowError(
        'Existing variant serialization setting conflicts with the import row',
        row.normalizedPayload,
      );
    }
    return { productId: product.id, itemVariantId: existingVariant.id };
  }

  const insertedVariant = await client.query<{ id: string }>(
    `INSERT INTO item_variants (
       company_id, product_id, item_code, sku, variant_name, color,
       storage_capacity, mrp, is_serialized, is_active
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, TRUE)
     RETURNING id`,
    [
      companyId,
      product.id,
      variantCode,
      variantSku,
      row.variantName,
      row.color,
      row.storageCapacity,
      row.mrp,
      row.serialized,
    ],
  );
  return { productId: product.id, itemVariantId: insertedVariant.rows[0].id };
}

function isCorrectionRequired(serial: string): string | null {
  if (/^\d{15}$/.test(serial) && !isValidImei15(serial)) {
    return '15-digit IMEI failed the Luhn check';
  }
  if (/^\d{14}$/.test(serial) || /^\d{16}$/.test(serial)) {
    return `Numeric IMEI-like identifier has non-standard ${serial.length}-digit length`;
  }
  return null;
}

function makePlaceholderSerial(
  batchId: string,
  rowNumber: number,
  siteCode: string,
  unitIndex: number,
): string {
  const digest = createHash('sha256')
    .update(`${batchId}:${rowNumber}:${siteCode}:${unitIndex}`)
    .digest('hex')
    .slice(0, 10)
    .toUpperCase();
  const safeSite = siteCode.replace(/[^A-Z0-9]/gi, '').slice(0, 10);
  return `LEGACY-${safeSite}-${rowNumber}-${unitIndex}-${digest}`;
}

async function appendLegacyStockLedger(
  client: PoolClient,
  input: {
    companyId: string;
    productId: string;
    siteId: string;
    quantity: number;
    batchId: string;
    fileName: string;
    rowNumber: number;
    actorUserId: string;
  },
): Promise<void> {
  if (input.quantity <= 0) return;
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
    `${input.companyId}:${input.productId}:${input.siteId}`,
  ]);
  const balanceResult = await client.query<{ balance: number }>(
    `SELECT COALESCE(running_balance, 0)::int AS balance
     FROM stock_ledger
     WHERE company_id = $1 AND product_id = $2 AND site_id = $3
     ORDER BY created_at DESC, id DESC
     LIMIT 1 FOR UPDATE`,
    [input.companyId, input.productId, input.siteId],
  );
  const runningBalance = (balanceResult.rows[0]?.balance ?? 0) + input.quantity;
  await client.query(
    `INSERT INTO stock_ledger (
       company_id, product_id, site_id, txn_type, quantity_delta, running_balance,
       reason_code, notes, reference_no, actor_user_id, created_at
     ) VALUES ($1, $2, $3, 'OPENING_LOAD', $4, $5, 'LEGACY_IMPORT', $6, $7, $8, clock_timestamp())`,
    [
      input.companyId,
      input.productId,
      input.siteId,
      input.quantity,
      runningBalance,
      `BullMQ import batch ${input.batchId}, row ${input.rowNumber}`,
      `IMPORT:${input.batchId}:${input.rowNumber}`.slice(0, 100),
      input.actorUserId,
    ],
  );
}

async function checkSerialsAvailable(
  client: PoolClient,
  companyId: string,
  serials: string[],
  normalizedPayload: Record<string, unknown>,
): Promise<void> {
  const unique = new Set(serials.map((serial) => serial.toUpperCase()));
  if (unique.size !== serials.length) {
    throw new SkippedImportRowError(
      'The row contains duplicate serial or IMEI identifiers',
      normalizedPayload,
    );
  }
  if (!serials.length) return;
  const existing = await client.query<{ identifier: string | null }>(
    `SELECT COALESCE(imei_primary, imei_secondary, serial_number) AS identifier
     FROM inventory_units
     WHERE company_id = $1
       AND (
         UPPER(imei_primary) = ANY($2::text[])
         OR UPPER(imei_secondary) = ANY($2::text[])
         OR UPPER(serial_number) = ANY($2::text[])
       )
     LIMIT 1`,
    [companyId, serials.map((serial) => serial.toUpperCase())],
  );
  if (existing.rowCount) {
    throw new SkippedImportRowError(
      `Identifier "${existing.rows[0].identifier}" already exists in this company`,
      normalizedPayload,
    );
  }
}

async function loadRow(
  client: PoolClient,
  input: {
    companyId: string;
    actorUserId: string;
    batchId: string;
    fileName: string;
    rowNumber: number;
    headers: string[];
    row: unknown[];
    sitesByCode: Map<string, SiteRecord>;
    locations: LocationRecord[];
    seenRowKeys: Set<string>;
  },
): Promise<RowResult> {
  const rawSource = makeRawPayload(input.headers, input.row);
  const rawPayload = { source: rawSource };
  const rawRowKey = makeRowKey(rawSource);
  let normalized: NormalizedImportRow;
  try {
    normalized = normalizeRow(
      input.headers,
      input.row,
      input.sitesByCode,
      input.locations,
    );
  } catch (error) {
    if (error instanceof SkippedImportRowError) {
      return {
        status: 'SKIPPED',
        reason: error.message,
        rowKey: rawRowKey,
        rawPayload,
        normalizedPayload: error.normalizedPayload,
        itemVariantId: null,
        unitId: null,
      };
    }
    throw error;
  }

  const rowKey = makeRowKey({
    ...normalized.normalizedPayload,
    serials: normalized.serials,
  });
  if (input.seenRowKeys.has(rowKey)) {
    return {
      status: 'SKIPPED',
      reason: 'Duplicate normalized row in this file',
      rowKey,
      rawPayload: normalized.rawPayload,
      normalizedPayload: normalized.normalizedPayload,
      itemVariantId: null,
      unitId: null,
    };
  }

  try {
    const totalQuantity = normalized.stockLines.reduce(
      (sum, line) => sum + line.quantity,
      0,
    );
    if (normalized.serialized && normalized.serials.length > totalQuantity) {
      throw new SkippedImportRowError(
        `Received ${normalized.serials.length} identifiers for quantity ${totalQuantity}`,
        normalized.normalizedPayload,
        rowKey,
      );
    }
    if (!normalized.serialized && normalized.serials.length > 0) {
      throw new SkippedImportRowError(
        'Serial identifiers were supplied for a non-serialized variant',
        normalized.normalizedPayload,
        rowKey,
      );
    }
    await checkSerialsAvailable(
      client,
      input.companyId,
      normalized.serials,
      normalized.normalizedPayload,
    );

    const { productId, itemVariantId } = await getOrCreateVariant(
      client,
      input.companyId,
      normalized,
    );
    const corrections = normalized.corrections;
    const unitIds: string[] = [];
    const quantityBySite = new Map<string, number>();
    let serialIndex = 0;
    let movementSequence = 0;
    let unitIndex = 0;

    for (const line of [...normalized.stockLines].sort((a, b) =>
      a.site.id.localeCompare(b.site.id),
    )) {
      if (line.quantity <= 0) continue;
      quantityBySite.set(
        line.site.id,
        (quantityBySite.get(line.site.id) ?? 0) + line.quantity,
      );

      if (!normalized.serialized) {
        await appendMovement(client, {
          companyId: input.companyId,
          siteId: line.site.id,
          locationId: line.locationId,
          itemVariantId,
          productId,
          movementType: 'LEGACY_IMPORT',
          stockStatus: line.stockStatus,
          deltaQty: line.quantity,
          actorUserId: input.actorUserId,
          referenceType: 'IMPORT_BATCH',
          referenceId: `${input.batchId}:${input.rowNumber}:${movementSequence++}`,
          notes: `Imported from ${input.fileName}, row ${input.rowNumber}`,
        });
        continue;
      }

      for (let index = 0; index < line.quantity; index += 1) {
        const serial = normalized.serials[serialIndex];
        if (serial) serialIndex += 1;
        const serialCorrection = serial ? isCorrectionRequired(serial) : null;
        const fallbackSerial = makePlaceholderSerial(
          input.batchId,
          input.rowNumber,
          line.site.code,
          unitIndex,
        );
        if (!serial) {
          addCorrection(
            corrections,
            `${line.site.code}: missing serial identifier; a review placeholder was generated`,
          );
        }
        if (serialCorrection) {
          addCorrection(corrections, `${serial}: ${serialCorrection}; unit flagged for review`);
        }
        const numericImei = Boolean(serial && /^\d{14,16}$/.test(serial));
        const insertedUnit = await client.query<{ id: string }>(
          `INSERT INTO inventory_units (
             company_id, product_id, site_id, location_id, imei_primary,
             serial_number, status, needs_correction, correction_reason
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT DO NOTHING
           RETURNING id`,
          [
            input.companyId,
            productId,
            line.site.id,
            line.locationId,
            numericImei ? serial : null,
            serial ? (numericImei ? null : serial) : fallbackSerial,
            line.stockStatus,
            Boolean(serialCorrection || !serial),
            serialCorrection ?? (serial ? null : 'Legacy import did not include a unit identifier'),
          ],
        );
        if (!insertedUnit.rowCount) {
          throw new SkippedImportRowError(
            `Identifier "${serial ?? fallbackSerial}" already exists in this company`,
            normalized.normalizedPayload,
          );
        }
        const unitId = insertedUnit.rows[0].id;
        unitIds.push(unitId);
        await appendMovement(client, {
          companyId: input.companyId,
          siteId: line.site.id,
          locationId: line.locationId,
          itemVariantId,
          productId,
          movementType: 'LEGACY_IMPORT',
          stockStatus: line.stockStatus,
          deltaQty: 1,
          unitId,
          actorUserId: input.actorUserId,
          referenceType: 'IMPORT_BATCH',
          referenceId: `${input.batchId}:${input.rowNumber}:${movementSequence++}`,
          notes: `Imported from ${input.fileName}, row ${input.rowNumber}`,
        });
        unitIndex += 1;
      }
    }

    for (const [siteId, quantity] of quantityBySite) {
      await appendLegacyStockLedger(client, {
        companyId: input.companyId,
        productId,
        siteId,
        quantity,
        batchId: input.batchId,
        fileName: input.fileName,
        rowNumber: input.rowNumber,
        actorUserId: input.actorUserId,
      });
    }

    const normalizedPayload = {
      ...normalized.normalizedPayload,
      productId,
      itemVariantId,
      unitIds,
    };
    return {
      status: corrections.length ? 'CORRECTED' : 'LOADED',
      reason: corrections.join('; '),
      rowKey,
      rawPayload: normalized.rawPayload,
      normalizedPayload,
      itemVariantId,
      unitId: unitIds[0] ?? null,
    };
  } catch (error) {
    if (error instanceof SkippedImportRowError) {
      error.rowKey ??= rowKey;
      throw error;
    }
    throw error;
  }
}

function parseWorkbook(buffer: Buffer, fileName: string): {
  headers: string[];
  rows: unknown[][];
} {
  const extension = fileName.toLowerCase().split('.').pop();
  if (!extension || !['xlsx', 'xls', 'csv'].includes(extension)) {
    throw new InvalidImportFileError('Only .xlsx, .xls, and .csv imports are supported');
  }
  let workbook: XLSX.WorkBook;
  try {
    workbook = XLSX.read(buffer, { type: 'buffer', cellDates: false });
  } catch {
    throw new InvalidImportFileError('Uploaded file could not be parsed as a spreadsheet');
  }
  const sheetName =
    workbook.SheetNames.find((name) => name.toUpperCase() === 'STOCK') ??
    workbook.SheetNames[0];
  const sheet = sheetName ? workbook.Sheets[sheetName] : undefined;
  if (!sheet) {
    throw new InvalidImportFileError('Spreadsheet contains no readable worksheet');
  }
  const sheetRows = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
    header: 1,
    raw: false,
    defval: '',
    blankrows: true,
  });
  const firstRow = sheetRows[0];
  if (!firstRow || !firstRow.length) {
    throw new InvalidImportFileError('Spreadsheet has no header row');
  }
  const headers = firstRow.map(headerName);
  let rows = sheetRows.slice(1);
  while (rows.length && rows[rows.length - 1].every((cell) => !cleanText(cell))) {
    rows = rows.slice(0, -1);
  }
  if (!rows.length) {
    throw new InvalidImportFileError('Spreadsheet contains no data rows');
  }
  if (rows.length > MAX_IMPORT_ROWS) {
    throw new InvalidImportFileError(
      `Spreadsheet exceeds the ${MAX_IMPORT_ROWS.toLocaleString()} row limit`,
    );
  }
  return { headers, rows };
}

async function saveRowResult(
  client: PoolClient,
  input: {
    batchId: string;
    companyId: string;
    rowNumber: number;
    result: RowResult;
  },
): Promise<void> {
  const { result } = input;
  const legacyDisposition =
    result.status === 'LOADED'
      ? 'LOADED'
      : result.status === 'CORRECTED'
        ? 'LOADED_WITH_CORRECTION'
        : 'EXCLUDED';
  await client.query(
    `INSERT INTO import_batch_rows (
       batch_id, company_id, row_number, disposition, status,
       notes, raw_payload, normalized_payload, reason,
       item_variant_id, unit_id, row_key
     ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $6, $9, $10, $11)`,
    [
      input.batchId,
      input.companyId,
      input.rowNumber,
      legacyDisposition,
      result.status,
      result.reason,
      JSON.stringify(result.rawPayload),
      JSON.stringify(result.normalizedPayload),
      result.itemVariantId,
      result.unitId,
      result.rowKey,
    ],
  );
  await client.query(
    `UPDATE import_batches
     SET loaded_count = loaded_count + CASE WHEN $2 = 'LOADED' THEN 1 ELSE 0 END,
         corrected_count = corrected_count + CASE WHEN $2 = 'CORRECTED' THEN 1 ELSE 0 END,
         skipped_count = skipped_count + CASE WHEN $2 = 'SKIPPED' THEN 1 ELSE 0 END,
         excluded_count = excluded_count + CASE WHEN $2 = 'SKIPPED' THEN 1 ELSE 0 END
     WHERE id = $1 AND status = 'PROCESSING'`,
    [input.batchId, result.status],
  );
}

export async function processImportBatch(batchId: string): Promise<{
  totalRows: number;
  loadedCount: number;
  correctedCount: number;
  skippedCount: number;
}> {
  const client = await pgPool.connect();
  const lockHash = createHash('sha256').update(batchId).digest();
  const lockKeys = [lockHash.readInt32BE(0), lockHash.readInt32BE(4)];
  let hasLock = false;
  let batchCompanyId = '';
  let completedCounts: {
    totalRows: number;
    loadedCount: number;
    correctedCount: number;
    skippedCount: number;
  } | null = null;
  try {
    await client.query('SELECT pg_advisory_lock($1, $2)', lockKeys);
    hasLock = true;
    const batchResult = await client.query<{
      company_id: string;
      uploaded_by_user_id: string | null;
      file_name: string;
      file_data: Buffer | null;
      status: string;
      total_rows: number;
      loaded_count: number;
      corrected_count: number;
      skipped_count: number;
    }>(
      `SELECT company_id, uploaded_by_user_id, file_name, file_data, status,
              total_rows, loaded_count, corrected_count, skipped_count
       FROM import_batches
       WHERE id = $1
       `,
      [batchId],
    );
    if (!batchResult.rowCount) throw new Error(`Import batch ${batchId} no longer exists`);
    const batch = batchResult.rows[0];
    if (batch.status === 'COMPLETED') {
      return {
        totalRows: batch.total_rows,
        loadedCount: batch.loaded_count,
        correctedCount: batch.corrected_count,
        skippedCount: batch.skipped_count,
      };
    }
    if (!batch.file_data) {
      throw new Error(`Import batch ${batchId} has no stored upload data`);
    }
    if (!batch.uploaded_by_user_id) {
      throw new Error(`Import batch ${batchId} has no uploading user`);
    }
    batchCompanyId = batch.company_id;

    await client.query(
      `UPDATE import_batches
       SET status = 'PROCESSING', error_message = NULL
       WHERE id = $1 AND status <> 'COMPLETED'`,
      [batchId],
    );

    const { headers, rows } = parseWorkbook(batch.file_data, batch.file_name);
    await client.query(
      'UPDATE import_batches SET total_rows = $1 WHERE id = $2 AND status = $3',
      [rows.length, batchId, 'PROCESSING'],
    );

    const [siteResult, locationResult] = await Promise.all([
      client.query<SiteRecord>(
        'SELECT id, code FROM sites WHERE company_id = $1 AND is_active = TRUE',
        [batch.company_id],
      ),
      client.query<LocationRecord>(
        `SELECT id, site_id, code, is_default
         FROM locations
         WHERE company_id = $1 AND is_active = TRUE`,
        [batch.company_id],
      ),
    ]);
    const sitesByCode = new Map(
      siteResult.rows.map((site) => [site.code.toUpperCase(), site]),
    );
    const previousRows = await client.query<{ row_key: string | null }>(
      `SELECT row_key
       FROM import_batch_rows
       WHERE batch_id = $1 AND row_key IS NOT NULL`,
      [batchId],
    );
    const seenRowKeys = new Set(
      previousRows.rows.map((row) => row.row_key).filter((key): key is string => key !== null),
    );

    for (let index = 0; index < rows.length; index += 1) {
      const rowNumber = index + 1;
      await client.query('BEGIN');
      try {
        const previous = await client.query(
          `SELECT 1
           FROM import_batch_rows
           WHERE batch_id = $1 AND row_number = $2`,
          [batchId, rowNumber],
        );
        if (previous.rowCount) {
          await client.query('COMMIT');
          continue;
        }
        const result = await loadRow(client, {
          companyId: batch.company_id,
          actorUserId: batch.uploaded_by_user_id,
          batchId,
          fileName: batch.file_name,
          rowNumber,
          headers,
          row: rows[index],
          sitesByCode,
          locations: locationResult.rows,
          seenRowKeys,
        });
        await saveRowResult(client, {
          batchId,
          companyId: batch.company_id,
          rowNumber,
          result,
        });
        await client.query('COMMIT');
        seenRowKeys.add(result.rowKey);
      } catch (error) {
        await client.query('ROLLBACK');
        if (!(error instanceof SkippedImportRowError)) throw error;
        await client.query('BEGIN');
        await saveRowResult(client, {
          batchId,
          companyId: batch.company_id,
          rowNumber,
          result: {
            status: 'SKIPPED',
            reason: error.message,
            rowKey:
              error.rowKey ??
              makeRowKey(makeRawPayload(headers, rows[index])),
            rawPayload: { source: makeRawPayload(headers, rows[index]) },
            normalizedPayload: error.normalizedPayload,
            itemVariantId: null,
            unitId: null,
          },
        });
        await client.query('COMMIT');
        seenRowKeys.add(error.rowKey ?? makeRowKey(makeRawPayload(headers, rows[index])));
      }
    }

    await client.query('BEGIN');
    try {
      await client.query(
        `UPDATE import_batches
         SET status = 'COMPLETED',
             completed_at = NOW(),
             error_message = NULL,
             file_data = NULL
         WHERE id = $1 AND status = 'PROCESSING'`,
        [batchId],
      );
      const counts = await client.query<{
        total_rows: number;
        loaded_count: number;
        corrected_count: number;
        skipped_count: number;
      }>(
        `SELECT total_rows, loaded_count, corrected_count, skipped_count
         FROM import_batches
         WHERE id = $1`,
        [batchId],
      );
      const finalCounts = counts.rows[0];
      if (
        finalCounts.loaded_count +
          finalCounts.corrected_count +
          finalCounts.skipped_count !==
        finalCounts.total_rows
      ) {
        throw new Error('Import row accounting did not balance');
      }
      await client.query('COMMIT');
      completedCounts = {
        totalRows: finalCounts.total_rows,
        loadedCount: finalCounts.loaded_count,
        correctedCount: finalCounts.corrected_count,
        skippedCount: finalCounts.skipped_count,
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  } finally {
    if (hasLock) {
      try {
        await client.query('SELECT pg_advisory_unlock($1, $2)', lockKeys);
      } catch (error) {
        console.error(`[Import worker] Could not release batch lock for ${batchId}`, error);
      }
    }
    client.release();
  }

  if (!completedCounts) {
    throw new Error(`Import batch ${batchId} did not produce completion counts`);
  }
  emitStockUpdated(batchCompanyId, {
    source: 'legacy_import',
    batchId,
    loadedCount: completedCounts.loadedCount,
    correctedCount: completedCounts.correctedCount,
    excludedCount: completedCounts.skippedCount,
  });
  return completedCounts;
}
