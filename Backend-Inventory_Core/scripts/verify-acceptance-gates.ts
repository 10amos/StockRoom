import 'dotenv/config';
import { Pool } from 'pg';
import Redis from 'ioredis';

const API_BASE_URL = (
  process.env.API_BASE_URL || 'http://localhost:4000/api/v1'
).replace(/\/+$/, '');
const DEFAULT_SEED_PASSWORD = 'StockRoom@123';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || DEFAULT_SEED_PASSWORD;
const STORE_MANAGER_PASSWORD =
  process.env.STORE_MANAGER_PASSWORD || DEFAULT_SEED_PASSWORD;
const OTHER_COMPANY_TOKEN = process.env.OTHER_COMPANY_TOKEN?.trim()
  .replace(/^Bearer\s+/i, '')
  .trim();
const ACCEPTANCE_BURST_SIZE = 50;

interface ApiResponse {
  status: number;
  body: unknown;
}

interface AuthenticatedUser {
  id: string;
  role: string;
  companyId: string;
  companyCode: string;
}

interface LoginResult {
  token: string;
  user: AuthenticatedUser;
}

interface TestUnit {
  id: string;
  product_id: string;
  site_id: string;
  sku: string;
  company_id: string;
}

interface Site {
  id: string;
  code: string;
  isActive?: boolean;
}

interface Product {
  id: string;
  sku: string;
  isSerialized: boolean;
}

const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ||
    'postgresql://stockroom_user:stockroom_password@localhost:5432/stockroom_inventory_core',
});

const redis = new Redis({
  host: process.env.REDIS_HOST || 'localhost',
  port: Number(process.env.REDIS_PORT || 6379),
  password: process.env.REDIS_PASSWORD || undefined,
  maxRetriesPerRequest: 1,
  enableOfflineQueue: false,
});

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  assert(
    typeof value === 'object' && value !== null && !Array.isArray(value),
    `${label} response was not an object`,
  );
  return value as Record<string, unknown>;
}

function requiredString(value: unknown, label: string): string {
  assert(typeof value === 'string' && value.length > 0, `${label} was missing`);
  return value;
}

function arrayFrom<T>(
  value: unknown,
  label: string,
  parse: (item: unknown) => T,
): T[] {
  assert(Array.isArray(value), `${label} response did not contain an array`);
  return value.map(parse);
}

function requireStatus(
  response: ApiResponse,
  expected: number[],
  label: string,
): void {
  assert(
    expected.includes(response.status),
    `${label}: expected HTTP ${expected.join('/')} but received ${response.status}: ${JSON.stringify(response.body)}`,
  );
}

async function apiRequest(
  method: string,
  path: string,
  token?: string,
  body?: unknown,
): Promise<ApiResponse> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const response = await fetch(`${API_BASE_URL}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsedBody: unknown = text;
  if (text) {
    try {
      parsedBody = JSON.parse(text) as unknown;
    } catch {
      parsedBody = text;
    }
  }
  return { status: response.status, body: parsedBody };
}

async function discoverUserEmail(
  companyId: string,
  role: 'ADMINISTRATOR' | 'STORE_MANAGER',
  requestedEmail?: string,
): Promise<string> {
  const result = await pool.query<{ email: string }>(
    `SELECT email
     FROM users
     WHERE company_id = $1 AND role = $2 AND is_active = TRUE
       AND ($3::text IS NULL OR LOWER(email) = LOWER($3))
     ORDER BY created_at, email
     LIMIT 1`,
    [companyId, role, requestedEmail || null],
  );
  const email = result.rows[0]?.email;
  assert(
    email,
    requestedEmail
      ? `No active ${role} account matching ${requestedEmail} was found in the Zenmark company`
      : `No active ${role} account was found in the Zenmark company`,
  );
  return email;
}

async function login(
  email: string,
  password: string,
  companyCode: string,
  expectedRole: 'ADMINISTRATOR' | 'STORE_MANAGER',
): Promise<LoginResult> {
  const response = await apiRequest('POST', '/auth/login', undefined, {
    email,
    password,
    companyCode,
  });
  requireStatus(response, [200], `${expectedRole} login`);
  const payload = asRecord(response.body, `${expectedRole} login`);
  const user = asRecord(payload.user, `${expectedRole} login user`);
  const token = requiredString(payload.token, `${expectedRole} JWT`);
  assert(
    user.role === expectedRole,
    `Expected ${expectedRole} login but received role ${String(user.role)}`,
  );
  return {
    token,
    user: {
      id: requiredString(user.id, `${expectedRole} user id`),
      role: expectedRole,
      companyId: requiredString(user.companyId, `${expectedRole} company id`),
      companyCode: requiredString(user.companyCode, `${expectedRole} company code`),
    },
  };
}

function parseSite(value: unknown): Site {
  const site = asRecord(value, 'Site');
  return {
    id: requiredString(site.id, 'Site id'),
    code: requiredString(site.code, 'Site code'),
    isActive: typeof site.isActive === 'boolean' ? site.isActive : undefined,
  };
}

function parseProduct(value: unknown): Product {
  const product = asRecord(value, 'Product');
  const isSerialized = product.isSerialized ?? product.is_serialized;
  assert(typeof isSerialized === 'boolean', 'Product serialization flag was missing');
  return {
    id: requiredString(product.id, 'Product id'),
    sku: requiredString(product.sku, 'Product SKU'),
    isSerialized,
  };
}

async function readProductStock(
  token: string,
  productId: string,
): Promise<Record<string, unknown>[]> {
  const response = await apiRequest(
    'GET',
    `/stock?productId=${encodeURIComponent(productId)}`,
    token,
  );
  requireStatus(response, [200], `Stock lookup for product ${productId}`);
  const payload = asRecord(response.body, 'Stock lookup');
  return arrayFrom(payload.sites, 'Stock lookup sites', (site) =>
    asRecord(site, 'Stock site'),
  );
}

async function readInTransitStock(token: string, productId: string): Promise<number> {
  const response = await apiRequest(
    'GET',
    `/stock?productId=${encodeURIComponent(productId)}`,
    token,
  );
  requireStatus(response, [200], `In-transit stock lookup for product ${productId}`);
  const payload = asRecord(response.body, 'Stock lookup');
  const inTransit = Number(payload.inTransit);
  assert(Number.isInteger(inTransit), 'Stock API returned an invalid inTransit quantity');
  return inTransit;
}

function stockQuantity(
  sites: Record<string, unknown>[],
  siteId: string,
): number {
  const site = sites.find((item) => item.site_id === siteId);
  assert(site, `Stock response did not include site ${siteId}`);
  const quantity = Number(site.sellable_qty);
  assert(Number.isFinite(quantity), `Invalid stock quantity for site ${siteId}`);
  return quantity;
}

async function countSellableUnits(
  companyId: string,
  productId: string,
  siteId: string,
): Promise<number> {
  const result = await pool.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
     FROM inventory_units
     WHERE company_id = $1 AND product_id = $2 AND site_id = $3
       AND status IN ('AVAILABLE', 'SEALED', 'OPEN_BOX') AND needs_correction = FALSE`,
    [companyId, productId, siteId],
  );
  return Number(result.rows[0].count);
}

async function assertNoNegativeBalances(companyId: string): Promise<void> {
  const result = await pool.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
     FROM (
       SELECT DISTINCT ON (product_id, site_id)
              product_id, site_id, running_balance
       FROM stock_ledger
       WHERE company_id = $1
       ORDER BY product_id, site_id, created_at DESC, id DESC
     ) latest_balances
     WHERE running_balance < 0`,
    [companyId],
  );
  assert(
    Number(result.rows[0].count) === 0,
    `Found ${result.rows[0].count} negative current site stock balance(s)`,
  );
  console.log('PASS: no negative current site stock balances');
}

async function getSelectedUnit(companyId: string): Promise<TestUnit> {
  const result = await pool.query<TestUnit>(
    `SELECT u.id, u.product_id, u.site_id, p.sku, u.company_id
     FROM inventory_units u
     JOIN products p ON p.id = u.product_id AND p.company_id = u.company_id
     JOIN sites source ON source.id = u.site_id AND source.company_id = u.company_id
     WHERE u.company_id = $1
       AND u.status = 'SEALED'
       AND u.needs_correction = FALSE
       AND p.is_serialized = TRUE
       AND source.is_active = TRUE
       AND EXISTS (
         SELECT 1 FROM sites destination
         WHERE destination.company_id = u.company_id
           AND destination.is_active = TRUE
           AND destination.id <> u.site_id
       )
     ORDER BY u.created_at, u.id
     LIMIT 1`,
    [companyId],
  );
  const unit = result.rows[0];
  assert(
    unit,
    'No SEALED serialized unit with an active, distinct destination site is available',
  );
  return unit;
}

async function run(): Promise<void> {
  console.warn(
    'WARNING: acceptance gates dispatch and ultimately sell one existing serialized unit. Run only against disposable/test inventory.',
  );
  const database = await pool.query<{ id: string; code: string }>(
    `SELECT id, code
     FROM companies
     WHERE is_active = TRUE
       AND (code ILIKE '%ZENMARK%' OR name ILIKE '%Zenmark%')
     ORDER BY CASE WHEN UPPER(code) = 'ZENMARK' THEN 0 ELSE 1 END, created_at
     LIMIT 1`,
  );
  const company = database.rows[0];
  assert(company, 'Could not discover an active Zenmark company in PostgreSQL');
  console.log(`PASS: connected to PostgreSQL; discovered company ${company.code}`);

  const redisPing = await redis.ping();
  assert(redisPing === 'PONG', `Redis returned ${redisPing} instead of PONG`);
  console.log('PASS: connected to Redis');

  const adminEmail = await discoverUserEmail(
    company.id,
    'ADMINISTRATOR',
    process.env.ADMIN_EMAIL,
  );
  const admin = await login(
    adminEmail,
    ADMIN_PASSWORD,
    company.code,
    'ADMINISTRATOR',
  );
  const managerEmail = await discoverUserEmail(
    company.id,
    'STORE_MANAGER',
    process.env.STORE_MANAGER_EMAIL,
  );
  await login(
    managerEmail,
    STORE_MANAGER_PASSWORD,
    company.code,
    'STORE_MANAGER',
  );
  console.log('PASS: administrator and store manager logged in');

  const health = await apiRequest('GET', '/health');
  requireStatus(health, [200], 'API health check');
  const healthBody = asRecord(health.body, 'API health');
  assert(
    healthBody.postgres === 'up' && healthBody.redis === 'PONG',
    `API health did not confirm PostgreSQL and Redis: ${JSON.stringify(health.body)}`,
  );
  console.log('PASS: API reports PostgreSQL and Redis healthy');

  const productsResponse = await apiRequest('GET', '/products', admin.token);
  requireStatus(productsResponse, [200], 'Product discovery');
  const listedProducts = arrayFrom(
    asRecord(productsResponse.body, 'Product discovery').items,
    'Product discovery items',
    parseProduct,
  );

  const unit = await getSelectedUnit(company.id);
  let product = listedProducts.find((item) => item.id === unit.product_id);
  if (!product) {
    const searchResponse = await apiRequest(
      'GET',
      `/products?search=${encodeURIComponent(unit.sku)}`,
      admin.token,
    );
    requireStatus(searchResponse, [200], 'Selected product lookup');
    const searchItems = arrayFrom(
      asRecord(searchResponse.body, 'Selected product lookup').items,
      'Selected product items',
      parseProduct,
    );
    product = searchItems.find((item) => item.id === unit.product_id);
  }
  assert(product?.isSerialized, 'Selected SEALED unit product was not listed as serialized');

  const sitesResponse = await apiRequest('GET', '/transfers/sites', admin.token);
  requireStatus(sitesResponse, [200], 'Active site discovery');
  const sites = arrayFrom(
    asRecord(sitesResponse.body, 'Active site discovery').items,
    'Active sites',
    parseSite,
  );
  const sourceSite = sites.find((site) => site.id === unit.site_id);
  const destinationSite = sites.find(
    (site) => site.id !== unit.site_id && site.isActive !== false,
  );
  assert(sourceSite, `Selected unit source site ${unit.site_id} was not available via API`);
  assert(destinationSite, 'No distinct active destination site is available via API');

  const initialStock = await readProductStock(admin.token, product.id);
  assert(
    initialStock.every((site) => Number(site.sellable_qty) >= 0),
    'Product stock API returned a negative site balance before the test',
  );
  console.log(
    `PASS: selected SEALED unit ${unit.id} (${product.sku}) at ${sourceSite.code}; destination ${destinationSite.code}`,
  );

  const burstTimestamp = Date.now();
  const draftResponse = await apiRequest('POST', '/transfers', admin.token, {
    transferNo: `GATE-${burstTimestamp}`,
    fromSiteId: sourceSite.id,
    toSiteId: destinationSite.id,
    vehicleRef: 'ACCEPTANCE-GATE',
    items: [{ productId: product.id, unitId: unit.id, quantity: 1 }],
  });
  requireStatus(draftResponse, [201], 'Transfer draft creation');
  const draftPayload = asRecord(draftResponse.body, 'Transfer draft response');
  const draftTransfer = asRecord(draftPayload.transfer, 'Transfer draft');
  const transferId = requiredString(draftTransfer.id, 'Draft transfer id');
  assert(draftTransfer.status === 'draft', 'New transfer was not created in draft status');

  const draftDetailsResponse = await apiRequest(
    'GET',
    `/transfers/${encodeURIComponent(transferId)}`,
    admin.token,
  );
  requireStatus(draftDetailsResponse, [200], 'Draft transfer detail lookup');
  const draftDetails = asRecord(draftDetailsResponse.body, 'Draft transfer details');
  const draftItems = arrayFrom(draftDetails.items, 'Draft transfer items', (item) =>
    asRecord(item, 'Draft transfer item'),
  );
  assert(draftItems.length === 1, 'Draft transfer did not contain exactly one item');
  const transferItemId = requiredString(draftItems[0].transferItemId, 'Transfer item id');
  const inTransitBeforeDispatch = await readInTransitStock(admin.token, product.id);
  const receiveDraft = await apiRequest(
    'POST',
    `/transfers/${encodeURIComponent(transferId)}/receive`,
    admin.token,
    { items: [{ transferItemId, receivedQty: 1 }] },
  );
  requireStatus(receiveDraft, [409], 'Receiving a draft transfer');
  assert(
    await readInTransitStock(admin.token, product.id) === inTransitBeforeDispatch,
    'Attempting to receive a draft changed stock in transit',
  );

  const burst = await Promise.all(
    Array.from({ length: ACCEPTANCE_BURST_SIZE }, () =>
      apiRequest(
        'POST',
        `/transfers/${encodeURIComponent(transferId)}/dispatch`,
        admin.token,
      ),
    ),
  );
  const winners = burst.filter((result) => result.status === 200 || result.status === 201);
  const conflicts = burst.filter((result) => result.status === 409);
  const serverErrors = burst.filter((result) => result.status >= 500);
  const otherStatuses = burst.filter(
    (result) =>
      ![200, 201, 409].includes(result.status) && result.status < 500,
  );
  assert(
    winners.length === 1 &&
      conflicts.length === ACCEPTANCE_BURST_SIZE - 1 &&
      serverErrors.length === 0 &&
      otherStatuses.length === 0,
    `50-request burst expected 1 winner, 49 conflicts, 0 server errors; received ${winners.length} winner(s), ${conflicts.length} conflict(s), ${serverErrors.length} server error(s), ${otherStatuses.length} other response(s)`,
  );
  await assertNoNegativeBalances(company.id);
  console.log(
    `PASS: ${ACCEPTANCE_BURST_SIZE}-request burst launched at ${new Date(burstTimestamp).toISOString()} produced one winner and 49 conflicts`,
  );

  const detailsResponse = await apiRequest(
    'GET',
    `/transfers/${encodeURIComponent(transferId)}`,
    admin.token,
  );
  requireStatus(detailsResponse, [200], 'Winning transfer detail lookup');
  const transferDetails = asRecord(detailsResponse.body, 'Transfer details');
  const transfer = asRecord(transferDetails.transfer, 'Transfer details');
  assert(transfer.status === 'dispatched', 'Dispatch did not move transfer into dispatched status');
  assert(Number(transfer.stockInTransit) === 1, 'Transfer details did not report one unit in transit');
  assert(
    await readInTransitStock(admin.token, product.id) === inTransitBeforeDispatch + 1,
    'Stock API did not report the dispatched unit in transit',
  );
  const transferItemId = requiredString(draftItems[0].transferItemId, 'Transfer item id');

  const stockBeforeReceive = await countSellableUnits(
    company.id,
    product.id,
    destinationSite.id,
  );
  const firstReceive = await apiRequest(
    'POST',
    `/transfers/${encodeURIComponent(transferId)}/receive`,
    admin.token,
    { items: [{ transferItemId, receivedQty: 1 }] },
  );
  requireStatus(firstReceive, [200], 'First transfer receive');
  const receivePayload = asRecord(firstReceive.body, 'Receive response');
  assert(Number(receivePayload.stockInTransit) === 0, 'Receive response did not clear transfer stock in transit');
  assert(
    await readInTransitStock(admin.token, product.id) === inTransitBeforeDispatch,
    'Receiving did not reduce stock in transit by exactly the dispatched quantity',
  );
  const stockAfterReceive = await countSellableUnits(
    company.id,
    product.id,
    destinationSite.id,
  );
  assert(
    stockAfterReceive === stockBeforeReceive + 1,
    `First receive should add exactly one sellable unit at destination (before ${stockBeforeReceive}, after ${stockAfterReceive})`,
  );

  const secondReceive = await apiRequest(
    'POST',
    `/transfers/${encodeURIComponent(transferId)}/receive`,
    admin.token,
    { items: [{ transferItemId, receivedQty: 1 }] },
  );
  requireStatus(secondReceive, [409], 'Duplicate transfer receive');
  const stockAfterSecondReceive = await countSellableUnits(
    company.id,
    product.id,
    destinationSite.id,
  );
  assert(
    stockAfterSecondReceive === stockAfterReceive,
    `Duplicate receive changed destination stock from ${stockAfterReceive} to ${stockAfterSecondReceive}`,
  );
  console.log('PASS: transfer receive succeeded once; duplicate receive returned 409 without stock increase');

  const stockAfterReceiveApi = await readProductStock(admin.token, product.id);
  assert(
    stockQuantity(stockAfterReceiveApi, destinationSite.id) === stockAfterReceive,
    'Stock API did not match the PostgreSQL destination balance after receiving',
  );

  const markDemo = await apiRequest(
    'POST',
    `/units/${encodeURIComponent(unit.id)}/mark-demo`,
    admin.token,
    {},
  );
  requireStatus(markDemo, [200], 'Mark unit as demo');
  const demoSale = await apiRequest(
    'POST',
    `/units/${encodeURIComponent(unit.id)}/sell`,
    admin.token,
    {
      billNumber: `GATE-DEMO-${Date.now()}`,
      saleType: 'NEW',
    },
  );
  requireStatus(demoSale, [409, 422], 'Attempt to sell DEMO as NEW');

  const convertOpenBox = await apiRequest(
    'POST',
    `/units/${encodeURIComponent(unit.id)}/convert-open-box`,
    admin.token,
    { reason: 'Acceptance test verifies guarded DEMO to OPEN_BOX conversion' },
  );
  requireStatus(convertOpenBox, [200], 'Convert DEMO unit to OPEN_BOX');
  const openBoxSale = await apiRequest(
    'POST',
    `/units/${encodeURIComponent(unit.id)}/sell`,
    admin.token,
    {
      billNumber: `GATE-OPEN-BOX-${Date.now()}`,
      saleType: 'OPEN_BOX',
    },
  );
  requireStatus(openBoxSale, [200], 'Sell converted OPEN_BOX unit');
  const soldUnit = await pool.query<{ status: string }>(
    'SELECT status FROM inventory_units WHERE id = $1 AND company_id = $2',
    [unit.id, company.id],
  );
  assert(soldUnit.rows[0]?.status === 'SOLD', 'Converted OPEN_BOX unit was not sold');
  console.log('PASS: DEMO sale as NEW was rejected; converted OPEN_BOX sale succeeded');

  if (OTHER_COMPANY_TOKEN) {
    const isolationChecks = await Promise.all([
      apiRequest(
        'GET',
        `/units/${encodeURIComponent(unit.id)}/history`,
        OTHER_COMPANY_TOKEN,
      ),
      apiRequest(
        'GET',
        `/stock?productId=${encodeURIComponent(product.id)}`,
        OTHER_COMPANY_TOKEN,
      ),
      apiRequest(
        'GET',
        `/transfers/${encodeURIComponent(transferId)}`,
        OTHER_COMPANY_TOKEN,
      ),
    ]);
    const names = ['unit', 'product stock', 'transfer'];
    isolationChecks.forEach((response, index) =>
      requireStatus(response, [404], `Cross-company ${names[index]} isolation`),
    );
    console.log('PASS: other-company token received 404 for unit, product, and transfer');
  } else {
    console.log('SKIP: cross-company isolation (OTHER_COMPANY_TOKEN was not provided)');
  }

  await assertNoNegativeBalances(company.id);
  console.log('All requested acceptance gates passed.');
}

run()
  .catch((error: unknown) => {
    console.error(
      `Acceptance gate failure: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    redis.disconnect();
    await pool.end();
  });
