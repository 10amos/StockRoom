import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildReceivePayload,
  describeTransitionError,
  dispatchBlockers,
  filterTransfers,
  nextAction,
  summariseTransit,
} from '../Src/pages/transferBoard.ts'

const transfer = (overrides) => ({
  id: 'a', transferNo: 'T1', status: 'draft', fromSiteId: 's1', fromSiteCode: 'S1',
  toSiteId: 's2', toSiteCode: 'S2', vehicleRef: null, quantity: 1, stockInTransit: 0,
  updatedAt: '', sourceLocations: ['Main'], destinationLocation: 'Back', ...overrides,
})

const serialItem = (overrides) => ({
  transferItemId: 'i1', productId: 'p', unitId: 'u1', dispatchedQty: 1, receivedQty: null,
  sku: 'SKU', brand: 'B', modelName: 'M', variantSpec: null, isSerialized: true,
  imeiPrimary: null, imeiSecondary: null, serialNumber: 'SN-1', unitStatus: 'AVAILABLE', ...overrides,
})

test('only the valid next step is offered per status', () => {
  assert.equal(nextAction('draft'), 'dispatch')
  assert.equal(nextAction('dispatched'), 'receive')
  assert.equal(nextAction('received'), null)
})

test('filters by status, sites and location; summarises transit', () => {
  const items = [
    transfer({ id: '1' }),
    transfer({ id: '2', status: 'dispatched', stockInTransit: 3, toSiteId: 's3', destinationLocation: 'Shelf' }),
  ]
  assert.deepEqual(filterTransfers(items, { status: 'dispatched', fromSiteId: '', toSiteId: '', location: '' }).map((i) => i.id), ['2'])
  assert.deepEqual(filterTransfers(items, { status: '', fromSiteId: '', toSiteId: 's3', location: '' }).map((i) => i.id), ['2'])
  assert.deepEqual(filterTransfers(items, { status: '', fromSiteId: '', toSiteId: '', location: 'shel' }).map((i) => i.id), ['2'])
  assert.deepEqual(summariseTransit(items), { units: 3, transfers: 1 })
})

test('demo and faulty units block dispatch', () => {
  assert.equal(dispatchBlockers([serialItem()]).length, 0)
  assert.match(dispatchBlockers([serialItem({ unitStatus: 'DEMO' })])[0], /demo/)
  assert.match(dispatchBlockers([serialItem({ unitStatus: 'FAULTY' })])[0], /service/)
})

test('receive requires matching serial, or a note for shortfalls', () => {
  const item = serialItem()
  assert.equal(buildReceivePayload([item], { i1: { scanned: 'wrong', notReceived: false, quantity: '1' } }, '').payload, null)
  const ok = buildReceivePayload([item], { i1: { scanned: 'sn-1', notReceived: false, quantity: '1' } }, '')
  assert.deepEqual(ok.payload.items, [{ transferItemId: 'i1', receivedQty: 1 }])
  const short = { i1: { scanned: '', notReceived: true, quantity: '1' } }
  assert.equal(buildReceivePayload([item], short, '').payload, null)
  assert.equal(buildReceivePayload([item], short, '').needsNote, true)
  assert.equal(buildReceivePayload([item], short, 'lost in transit').payload.items[0].receivedQty, 0)
})

test('conflict errors explain and are marked as stale', () => {
  assert.match(describeTransitionError('receive', 409, 'x'), /refreshed/)
  assert.match(describeTransitionError('dispatch', 400, 'bad'), /rejected/)
})
