import 'dotenv/config';
import { createHash, randomBytes } from 'node:crypto';
import { request as requestHttp } from 'node:http';
import { request as requestHttps } from 'node:https';
import { pgPool, redis } from '../Src/config/db';
import { importWorker } from '../Src/workers/import.worker';

interface ApiObject {
  [key: string]: unknown;
}

interface BatchSummary {
  batchId: string;
  fileSha256: string;
  status: string;
  totalRows: number;
  loadedCount: number;
  correctedCount: number;
  skippedCount: number;
  isIdempotentReplay: boolean;
  errorMessage: string | null;
}

interface ImportRow {
  rowNumber: number;
  rowKey: string;
  status: string;
  outcome: string;
  reason: string;
  detailReason: string;
  itemVariantId: string | null;
  unitId: string | null;
  rawPayload: unknown;
  normalizedPayload: unknown;
  createdAt: string;
}

interface ImportReport {
  batch: ApiObject;
  rows: ImportRow[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    pageCount: number;
  };
}

interface JsonRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: Buffer | string;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function asObject(value: unknown, label: string): ApiObject {
  assert(
    typeof value === 'object' && value !== null && !Array.isArray(value),
    `${label} response was not an object`,
  );
  return value as ApiObject;
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  assert(value, `Set ${name} to the dedicated test environment value`);
  return value;
}

async function requestJson(
  url: string,
  init: JsonRequestOptions = {},
): Promise<ApiObject> {
  const parsedUrl = new URL(url);
  const request = parsedUrl.protocol === 'https:' ? requestHttps : requestHttp;
  const method = init.method ?? 'GET';
  return new Promise((resolve, reject) => {
    const requestOptions = {
      protocol: parsedUrl.protocol,
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || undefined,
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method,
      headers: init.headers,
      agent: false,
    };
    const outgoing = request(requestOptions, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer | string) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      response.on('error', reject);
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body: unknown = {};
        if (text) {
          try {
            body = JSON.parse(text) as unknown;
          } catch {
            body = text;
          }
        }
        const statusCode = response.statusCode ?? 0;
        if (statusCode < 200 || statusCode >= 300) {
          reject(
            new Error(
              `${method} ${url} returned HTTP ${statusCode}: ${typeof body === 'string' ? body : JSON.stringify(body)}`,
            ),
          );
          return;
        }
        try {
          resolve(asObject(body, `${method} ${url}`));
        } catch (error) {
          reject(error);
        }
      });
    });
    outgoing.on('error', reject);
    if (init.body) outgoing.write(init.body);
    outgoing.end();
  });
}

function makeCsv(siteCode: string): Buffer {
  const values = [
    [
      'ITEM_CODE',
      'SKU',
      'BRAND',
      'CATEGORY',
      'MODEL',
      'VARIANT_NAME',
      'SITE_CODE',
      'QUANTITY',
      'STATUS',
      'MRP',
      'IS_SERIALIZED',
      'SERIAL',
      'VERIFY_FIXTURE_VERSION',
    ],
    [
      'VERIFY-BULLMQ-LOADED',
      'VERIFY-BULLMQ-LOADED',
      'Example Devices',
      'ACCESSORY',
      'Importer Test Charger',
      'USB-C Charger',
      siteCode,
      '3',
      'SEALED',
      '25.00',
      'false',
      '',
      'v2',
    ],
    [
      'VERIFY-BULLMQ-UNIT',
      'VERIFY-BULLMQ-UNIT',
      'Example Devices',
      'MOBILE',
      'Importer Test Phone',
      'Test Phone Serialized',
      siteCode,
      '1',
      'SEALED',
      '100.00',
      'true',
      'VERIFY-BULLMQ-SERIAL-0002',
      'v2',
    ],
    [
      'VERIFY-BULLMQ-LOADED',
      'VERIFY-BULLMQ-LOADED',
      'Example Devices',
      'ACCESSORY',
      'Importer Test Charger',
      'USB-C Charger',
      siteCode,
      '3',
      'SEALED',
      '25.00',
      'false',
      '',
      'v2',
    ],
    [
      'VERIFY-BULLMQ-CORRECTED',
      'VERIFY-BULLMQ-CORRECTED',
      '  Example   Devices ',
      'accessory',
      'Importer Test Cable',
      'USB-C Cable',
      siteCode,
      '2.5',
      'good',
      '10.00',
      'false',
      '',
      'v2',
    ],
    [
      'VERIFY-BULLMQ-SKIPPED',
      'VERIFY-BULLMQ-SKIPPED',
      '',
      'ACCESSORY',
      'Missing Brand Item',
      'Missing Brand Variant',
      siteCode,
      '1',
      'SEALED',
      '5.00',
      'false',
      '',
      'v2',
    ],
  ];
  const csv = values
    .map((row) =>
      row
        .map((value) => `"${String(value).replace(/"/g, '""')}"`)
        .join(','),
    )
    .join('\r\n');
  return Buffer.from(csv, 'utf8');
}

async function uploadCsv(
  apiBaseUrl: string,
  token: string,
  bytes: Buffer,
): Promise<{ batchId: string; status: string; duplicate: boolean }> {
  const boundary = `stockroom-import-${randomBytes(16).toString('hex')}`;
  const multipartBody = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="bullmq-import-verification.csv"\r\nContent-Type: text/csv\r\n\r\n`,
      'utf8',
    ),
    bytes,
    Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'),
  ]);
  const responseBody = await requestJson(`${apiBaseUrl}/imports`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': String(multipartBody.length),
    },
    body: multipartBody,
  });
  assert(typeof responseBody.batchId === 'string', 'Upload response omitted batchId');
  assert(typeof responseBody.status === 'string', 'Upload response omitted status');
  assert(typeof responseBody.duplicate === 'boolean', 'Upload response omitted duplicate');
  return {
    batchId: responseBody.batchId,
    status: responseBody.status,
    duplicate: responseBody.duplicate,
  };
}

async function readBatch(
  apiBaseUrl: string,
  token: string,
  batchId: string,
): Promise<BatchSummary> {
  const body = await requestJson(
    `${apiBaseUrl}/imports/${encodeURIComponent(batchId)}`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  return {
    batchId: String(body.batchId),
    fileSha256: String(body.fileSha256),
    status: String(body.status),
    totalRows: Number(body.totalRows),
    loadedCount: Number(body.loadedCount),
    correctedCount: Number(body.correctedCount),
    skippedCount: Number(body.skippedCount),
    isIdempotentReplay: body.isIdempotentReplay === true,
    errorMessage: typeof body.errorMessage === 'string' ? body.errorMessage : null,
  };
}

async function waitForCompletion(
  apiBaseUrl: string,
  token: string,
  batchId: string,
): Promise<BatchSummary> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const batch = await readBatch(apiBaseUrl, token, batchId);
    if (batch.status === 'COMPLETED') return batch;
    if (batch.status === 'FAILED') {
      throw new Error(`Import batch failed: ${batch.errorMessage ?? 'unknown error'}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out waiting for import batch ${batchId}`);
}

async function readReport(
  apiBaseUrl: string,
  token: string,
  batchId: string,
  options: { status?: string; page?: number; limit?: number } = {},
): Promise<ImportReport> {
  const query = new URLSearchParams({
    page: String(options.page ?? 1),
    limit: String(options.limit ?? 200),
  });
  if (options.status) query.set('status', options.status);
  const body = await requestJson(
    `${apiBaseUrl}/imports/${encodeURIComponent(batchId)}/rows?${query.toString()}`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  assert(Array.isArray(body.rows), 'Import report omitted its rows array');
  const pagination = asObject(body.pagination, 'Import pagination');
  return {
    batch: asObject(body.batch, 'Import report batch'),
    rows: body.rows as ImportRow[],
    pagination: {
      page: Number(pagination.page),
      limit: Number(pagination.limit),
      total: Number(pagination.total),
      pageCount: Number(pagination.pageCount),
    },
  };
}

async function readLedgerImpact(
  companyId: string,
  batchId: string,
): Promise<{
  movementCount: number;
  movementQuantity: number;
  serializedUnits: number;
  legacyRows: number;
  legacyQuantity: number;
}> {
  const [movements, serializedUnits, legacyLedger] = await Promise.all([
    pgPool.query<{ count: string; quantity: string }>(
      `SELECT COUNT(*)::text AS count,
              COALESCE(SUM(delta_qty), 0)::text AS quantity
       FROM stock_movements
       WHERE company_id = $1 AND reference_type = 'IMPORT_BATCH'
         AND reference_id LIKE $2`,
      [companyId, `${batchId}:%`],
    ),
    pgPool.query<{ count: string }>(
      `SELECT COUNT(DISTINCT unit_id)::text AS count
       FROM stock_movements
       WHERE company_id = $1 AND reference_type = 'IMPORT_BATCH'
         AND reference_id LIKE $2 AND unit_id IS NOT NULL`,
      [companyId, `${batchId}:%`],
    ),
    pgPool.query<{ count: string; quantity: string }>(
      `SELECT COUNT(*)::text AS count,
              COALESCE(SUM(quantity_delta), 0)::text AS quantity
       FROM stock_ledger
       WHERE company_id = $1 AND reference_no LIKE $2`,
      [companyId, `IMPORT:${batchId}:%`],
    ),
  ]);
  return {
    movementCount: Number(movements.rows[0].count),
    movementQuantity: Number(movements.rows[0].quantity),
    serializedUnits: Number(serializedUnits.rows[0].count),
    legacyRows: Number(legacyLedger.rows[0].count),
    legacyQuantity: Number(legacyLedger.rows[0].quantity),
  };
}

async function main(): Promise<void> {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Refusing to append verification stock movements in production');
  }
  assert(
    process.env.ALLOW_IMPORT_TEST_DATA === '1',
    'Set ALLOW_IMPORT_TEST_DATA=1 to confirm this test may append permanent audit-ledger rows',
  );
  const email = requiredEnv('IMPORT_TEST_EMAIL');
  const password = requiredEnv('IMPORT_TEST_PASSWORD');
  const companyCode = requiredEnv('IMPORT_TEST_COMPANY_CODE');
  const siteCode = requiredEnv('IMPORT_TEST_SITE_CODE');
  const apiBaseUrl = (
    process.env.API_BASE_URL || 'http://localhost:4000/api/v1'
  ).replace(/\/+$/, '');

  await importWorker.waitUntilReady();
  const login = await requestJson(`${apiBaseUrl}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, companyCode }),
  });
  const user = asObject(login.user, 'Login user');
  assert(typeof login.token === 'string', 'Login response omitted its token');
  assert(typeof user.companyId === 'string', 'Login response omitted companyId');
  const token = login.token;
  const companyId = user.companyId;
  const fileBytes = makeCsv(siteCode);
  const expectedFileHash = createHash('sha256').update(fileBytes).digest('hex');

  const firstUpload = await uploadCsv(apiBaseUrl, token, fileBytes);
  assert(firstUpload.status === 'QUEUED' || firstUpload.status === 'PROCESSING' || firstUpload.status === 'COMPLETED',
    `Unexpected initial upload status ${firstUpload.status}`);
  const firstBatch = await waitForCompletion(apiBaseUrl, token, firstUpload.batchId);
  assert(
    firstBatch.fileSha256 === expectedFileHash,
    'Batch file SHA-256 does not match the uploaded bytes',
  );
  assert(firstBatch.totalRows === 5, `Expected 5 rows, got ${firstBatch.totalRows}`);
  assert(firstBatch.loadedCount === 2, `Expected 2 LOADED rows, got ${firstBatch.loadedCount}`);
  assert(firstBatch.correctedCount === 1, `Expected 1 CORRECTED row, got ${firstBatch.correctedCount}`);
  assert(firstBatch.skippedCount === 2, `Expected 2 SKIPPED rows, got ${firstBatch.skippedCount}`);

  const firstReport = await readReport(apiBaseUrl, token, firstUpload.batchId);
  assert(firstReport.pagination.total === 5, 'Expected exactly five persisted row reports');
  assert(
    firstReport.rows.map((row) => row.status).join(',') ===
      'LOADED,LOADED,SKIPPED,CORRECTED,SKIPPED',
    `Unexpected row statuses: ${firstReport.rows.map((row) => row.status).join(', ')}`,
  );
  assert(
    firstReport.rows[2].reason.includes('Duplicate normalized row') &&
      firstReport.rows[3].reason.length > 0 &&
      firstReport.rows[4].reason.length > 0,
    'Corrected and skipped rows must include reasons',
  );
  assert(firstReport.rows[1].unitId, 'Serialized row did not record its inventory unit');
  assert(
    firstReport.rows.every((row) => /^[0-9a-f]{64}$/i.test(row.rowKey)),
    'Every audited row must have a deterministic SHA-256 row key',
  );
  const firstPage = await readReport(apiBaseUrl, token, firstUpload.batchId, {
    page: 1,
    limit: 2,
  });
  const secondPage = await readReport(apiBaseUrl, token, firstUpload.batchId, {
    page: 2,
    limit: 2,
  });
  const thirdPage = await readReport(apiBaseUrl, token, firstUpload.batchId, {
    page: 3,
    limit: 2,
  });
  const loadedFilter = await readReport(apiBaseUrl, token, firstUpload.batchId, {
    status: 'LOADED',
  });
  const legacyCorrectedFilter = await readReport(
    apiBaseUrl,
    token,
    firstUpload.batchId,
    { status: 'LOADED_WITH_CORRECTION' },
  );
  const legacySkippedFilter = await readReport(apiBaseUrl, token, firstUpload.batchId, {
    status: 'EXCLUDED',
  });
  assert(
    firstPage.rows.length === 2 &&
      secondPage.rows.length === 2 &&
      thirdPage.rows.length === 1 &&
      firstPage.pagination.pageCount === 3,
    'Import row report pagination did not return the expected pages',
  );
  assert(
    loadedFilter.rows.length === 2 &&
      loadedFilter.rows.every((row) => row.status === 'LOADED'),
    'Import row status filter did not return only LOADED rows',
  );
  assert(
    legacyCorrectedFilter.rows.length === 1 &&
      legacyCorrectedFilter.rows[0].status === 'CORRECTED' &&
      legacyCorrectedFilter.rows[0].outcome === 'LOADED_WITH_CORRECTION',
    'Legacy corrected-row filter compatibility failed',
  );
  assert(
    legacySkippedFilter.rows.length === 2 &&
      legacySkippedFilter.rows.every(
        (row) => row.status === 'SKIPPED' && row.outcome === 'EXCLUDED',
      ),
    'Legacy excluded-row filter compatibility failed',
  );
  const baselineImpact = await readLedgerImpact(companyId, firstUpload.batchId);
  assert(
    baselineImpact.serializedUnits === 1,
    `Expected one serialized inventory unit, got ${baselineImpact.serializedUnits}`,
  );

  const secondUpload = await uploadCsv(apiBaseUrl, token, fileBytes);
  assert(secondUpload.batchId === firstUpload.batchId, 'Duplicate file created a different batch');
  assert(secondUpload.duplicate, 'Second upload was not marked as a duplicate');
  const secondBatch = await waitForCompletion(apiBaseUrl, token, secondUpload.batchId);
  assert(secondBatch.isIdempotentReplay, 'Duplicate batch was not marked as an idempotent replay');
  const secondReport = await readReport(apiBaseUrl, token, secondUpload.batchId);
  const repeatedImpact = await readLedgerImpact(companyId, secondUpload.batchId);

  assert(
    JSON.stringify(firstReport.rows) === JSON.stringify(secondReport.rows),
    'Exact duplicate upload changed the row-by-row report',
  );
  assert(
    firstBatch.totalRows === secondBatch.totalRows &&
      firstBatch.loadedCount === secondBatch.loadedCount &&
      firstBatch.correctedCount === secondBatch.correctedCount &&
      firstBatch.skippedCount === secondBatch.skippedCount,
    'Exact duplicate upload changed batch counts',
  );
  assert(
    JSON.stringify(baselineImpact) === JSON.stringify(repeatedImpact),
    `Exact duplicate upload double-counted stock: before=${JSON.stringify(baselineImpact)} after=${JSON.stringify(repeatedImpact)}`,
  );

  console.log(
    `PASS: BullMQ import ${firstUpload.batchId}; rows LOADED=2, CORRECTED=1, SKIPPED=2; exact duplicate preserved row report and ledger totals.`,
  );
  console.log(`Ledger movements: ${JSON.stringify(baselineImpact)}`);
}

async function runVerification(): Promise<void> {
  let exitCode = 0;
  try {
    await main();
  } catch (error) {
    console.error('[BullMQ import verification] Failed', error);
    exitCode = 1;
  }
  try {
    await importWorker.close(true);
  } catch (error) {
    console.error('[BullMQ import verification] Failed to close the worker', error);
    exitCode = 1;
  }
  redis.disconnect();
  try {
    await pgPool.end();
  } catch (error) {
    console.error('[BullMQ import verification] Failed to close PostgreSQL', error);
    exitCode = 1;
  }
  await new Promise<void>((resolve) => setImmediate(resolve));
  process.exit(exitCode);
}

void runVerification();
