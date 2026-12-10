import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { validateReceiptLines } from '../Src/pages/purchaseOrderReceive.ts'

const line = (id, received = 0, isSerialized = true) => ({
  id, productId: id, sku: id, brand: 'Brand', modelName: 'Model', variantSpec: null,
  isSerialized, orderedQuantity: 3, receivedQuantity: received,
})
const draft = (quantity, identifiers = '', identifierType = 'serialNumber') => ({
  quantity, identifiers, identifierType,
})

test('parses bulk serials and explicit IMEIs into a partial receipt', () => {
  const result = validateReceiptLines([line('a')], {
    a: draft('2', '  IMEI:490154203237518 \r\n SN:abc-123 '),
  })
  assert.deepEqual(result.errors, {})
  assert.deepEqual(result.lines, [{
    poLineId: 'a', quantity: 2,
    units: [{ imeiPrimary: '490154203237518' }, { serialNumber: 'abc-123' }],
  }])
})

test('rejects missing, duplicate and excessive identifiers across lines', () => {
  const result = validateReceiptLines([line('a', 2), line('b')], {
    a: draft('2', 'SN:abc\nIMEI:ABC'),
    b: draft('2', 'abc'),
  })
  assert.match(result.errors.a.join(' '), /exceeds/i)
  assert.match(result.errors.a.join(' '), /identifiers exceed/i)
  assert.match(result.errors.a.join(' '), /duplicate/i)
  assert.match(result.errors.b.join(' '), /duplicate/i)
  assert.match(result.errors.b.join(' '), /one serial or IMEI per unit/i)
})

test('rejects blank and oversized identifiers and supports quantity-only lines', () => {
  const result = validateReceiptLines([line('a'), line('b', 0, false)], {
    a: draft('2', `IMEI:\n${'x'.repeat(81)}`),
    b: draft('3'),
  })
  assert.match(result.errors.a.join(' '), /cannot be empty/i)
  assert.match(result.errors.a.join(' '), /too long/i)
  assert.equal(result.errors.b, undefined)
  assert.deepEqual(result.lines[1], { poLineId: 'b', quantity: 3 })
})
