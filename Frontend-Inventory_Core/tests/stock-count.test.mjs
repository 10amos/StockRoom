import assert from 'node:assert/strict'
import test from 'node:test'
import {
  canApproveCount,
  describeApprovalError,
  formatVariance,
  parseSerials,
  summariseAdjustments,
} from '../Src/pages/stockCount.ts'

test('parseSerials splits pasted text, uppercases and reports duplicates', () => {
  const parsed = parseSerials('sn1, sn2;\nSN1\r\n  sn3  ')
  assert.deepEqual(parsed.serials, ['SN1', 'SN2', 'SN3'])
  assert.deepEqual(parsed.duplicates, ['SN1'])
})

test('formatVariance signs positive values and handles unsubmitted counts', () => {
  assert.equal(formatVariance(3), '+3')
  assert.equal(formatVariance(-2), '-2')
  assert.equal(formatVariance(0), '0')
  assert.equal(formatVariance(null), '—')
})

test('canApproveCount enforces role, status and escalation', () => {
  const pending = { status: 'PENDING_APPROVAL', requiresEscalation: false }
  assert.equal(canApproveCount('STORE_STAFF', pending).allowed, false)
  assert.equal(canApproveCount('STORE_MANAGER', pending).allowed, true)
  assert.equal(canApproveCount('STORE_MANAGER', { ...pending, requiresEscalation: true }).allowed, false)
  assert.equal(canApproveCount('CENTRAL_STORE', { ...pending, requiresEscalation: true }).allowed, true)
  assert.equal(canApproveCount('ADMINISTRATOR', { ...pending, status: 'APPROVED' }).allowed, false)
})

test('summariseAdjustments totals units and quantity changes', () => {
  const base = { identifier: null, fromStatus: null, toStatus: null, fromLocation: null, toLocation: null, note: '' }
  const line = {
    adjustments: [
      { ...base, kind: 'MARK_MISSING', delta: -1 },
      { ...base, kind: 'REGISTER_FOUND', delta: 1 },
      { ...base, kind: 'RELOCATE', delta: 0 },
      { ...base, kind: 'QUANTITY_ADJUSTMENT', delta: -4 },
      { ...base, kind: 'BLOCKED', delta: 0 },
    ],
  }
  assert.deepEqual(summariseAdjustments([line]), {
    unitsLeaving: 1,
    unitsArriving: 1,
    quantityDelta: -4,
    blocked: 1,
  })
})

test('describeApprovalError explains stale and forbidden approvals', () => {
  assert.match(describeApprovalError(409, 'changed'), /Refresh and review/)
  assert.match(describeApprovalError(403, 'nope'), /not permitted/)
})
