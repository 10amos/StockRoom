import assert from 'node:assert/strict';

const API_BASE_URL = process.env.API_BASE_URL || 'http://localhost:4000/api/v1';
const AUTH_TOKEN = process.env.AUTH_TOKEN || '';
const TEST_UNIT_ID = process.env.TEST_UNIT_ID || '';
const TEST_FROM_SITE_ID = process.env.TEST_FROM_SITE_ID || '';
const TEST_TO_SITE_ID = process.env.TEST_TO_SITE_ID || '';
const TEST_PRODUCT_ID = process.env.TEST_PRODUCT_ID || '';
const CONCURRENCY = 50;

interface BurstResult {
  status: number;
  body: Record<string, unknown>;
}

async function fireOne(path: string, payload: Record<string, unknown>, idx: number): Promise<BurstResult> {
  const res = await fetch(`${API_BASE_URL}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${AUTH_TOKEN}`,
      'X-Idempotency-Key': `conc-50-${Date.now()}-${idx}`,
    },
    body: JSON.stringify(payload),
  });

  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, body };
}

async function run50ConcurrencyTransferTest(): Promise<void> {
  assert.ok(AUTH_TOKEN, 'AUTH_TOKEN is required');
  assert.ok(TEST_UNIT_ID, 'TEST_UNIT_ID is required');
  assert.ok(TEST_FROM_SITE_ID, 'TEST_FROM_SITE_ID is required');
  assert.ok(TEST_TO_SITE_ID, 'TEST_TO_SITE_ID is required');
  assert.ok(TEST_PRODUCT_ID, 'TEST_PRODUCT_ID is required');
  assert.notEqual(TEST_FROM_SITE_ID, TEST_TO_SITE_ID, 'Source and destination sites must differ');

  const batchPrefix = `TRF-CONC-${Date.now()}`;

  const draft = await fireOne(
    '/transfers',
    {
      transferNo: batchPrefix,
      fromSiteId: TEST_FROM_SITE_ID,
      toSiteId: TEST_TO_SITE_ID,
      vehicleRef: 'CONCURRENCY-TEST',
      items: [{ productId: TEST_PRODUCT_ID, unitId: TEST_UNIT_ID, quantity: 1 }],
    },
    0,
  );
  assert.equal(draft.status, 201, `Draft creation failed: ${JSON.stringify(draft.body)}`);
  const transfer = draft.body['transfer'] as Record<string, unknown> | undefined;
  assert.ok(transfer && typeof transfer['id'] === 'string', 'Draft response omitted transfer id');
  const transferId = transfer['id'];

  const requests = Array.from({ length: CONCURRENCY }, (_, idx) =>
    fireOne(`/transfers/${encodeURIComponent(transferId)}/dispatch`, {}, idx)
  );

  const startedAt = Date.now();
  const results = await Promise.all(requests);
  const elapsedMs = Date.now() - startedAt;

  const winners = results.filter((r) => r.status === 200 || r.status === 201);
  const conflicts = results.filter((r) => r.status === 409);
  const serverErrors = results.filter((r) => r.status >= 500);
  const unexpected = results.filter((r) => ![200, 201, 409].includes(r.status));

  console.log(`Completed ${CONCURRENCY} concurrent requests in ${elapsedMs}ms`);
  console.log(`Winners (200): ${winners.length}`);
  console.log(`Conflicts (409):   ${conflicts.length}`);
  console.log(`Unexpected status: ${unexpected.length}`);
  console.log(`5xx Server errors: ${serverErrors.length}`);

  assert.equal(serverErrors.length, 0, 'Expected zero 5xx errors under 50-concurrency burst');
  assert.equal(unexpected.length, 0, 'Expected only 200 and 409 statuses');
  assert.equal(winners.length, 1, `Expected strictly 1 winner, got ${winners.length}`);
  assert.equal(conflicts.length, CONCURRENCY - 1, `Expected ${CONCURRENCY - 1} conflicts (409), got ${conflicts.length}`);

  console.log('PASS: Single-winner guarantee verified.');
}

run50ConcurrencyTransferTest().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
