export type CountStatus = 'DRAFT' | 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED'

export type CountAdjustmentKind =
  | 'QUANTITY_ADJUSTMENT'
  | 'MARK_MISSING'
  | 'REGISTER_FOUND'
  | 'RELOCATE'
  | 'RESTORE'
  | 'BLOCKED'

export interface CountAdjustmentPreview {
  kind: CountAdjustmentKind
  identifier: string | null
  delta: number
  fromStatus: string | null
  toStatus: string | null
  fromLocation: string | null
  toLocation: string | null
  note: string
}

export interface CountLineDetail {
  id: string
  productId: string
  sku: string
  productName: string
  isSerialized: boolean
  /** null until the count is submitted and system stock is snapshotted */
  expectedQuantity: number | null
  countedQuantity: number
  variance: number | null
  expectedSerials: string[]
  countedSerials: string[]
  missingSerials: string[]
  unexpectedSerials: string[]
  adjustmentReason: string | null
  reasonNote: string | null
  adjustments: CountAdjustmentPreview[]
}

export interface CountSummary {
  id: string
  status: CountStatus
  scopeLabel: string
  siteId: string
  siteName: string
  locationId: string | null
  locationName: string | null
  requiresEscalation: boolean
  submittedAt: string | null
  approvedAt: string | null
  rejectedAt: string | null
  rejectionReason: string | null
}

export interface CountListItem extends CountSummary {
  lineCount: number
  varianceCount: number
}

export interface CountDetail extends CountSummary {
  lines: CountLineDetail[]
}

export const STATUS_LABEL: Record<CountStatus, string> = {
  DRAFT: 'Draft',
  PENDING_APPROVAL: 'Pending approval',
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
}

const APPROVER_ROLES = ['ADMINISTRATOR', 'CENTRAL_STORE', 'STORE_MANAGER']
const CENTRAL_ONLY_ROLES = ['ADMINISTRATOR', 'CENTRAL_STORE']

export function isApproverRole(role: string | undefined): boolean {
  return role !== undefined && APPROVER_ROLES.includes(role)
}

/** Store managers cannot approve counts with missing or cross-site units. */
export function canApproveCount(
  role: string | undefined,
  count: Pick<CountSummary, 'status' | 'requiresEscalation'>,
): { allowed: boolean; reason: string | null } {
  if (!isApproverRole(role)) {
    return { allowed: false, reason: 'Only managers and approvers can approve counts.' }
  }
  if (count.status !== 'PENDING_APPROVAL') {
    return { allowed: false, reason: 'Only counts pending approval can be approved.' }
  }
  if (count.requiresEscalation && !CENTRAL_ONLY_ROLES.includes(role ?? '')) {
    return {
      allowed: false,
      reason:
        'This count has missing or cross-site units and needs Central Store or Administrator approval.',
    }
  }
  return { allowed: true, reason: null }
}

export function lineHasVariance(line: CountLineDetail): boolean {
  return (
    (line.variance ?? 0) !== 0 ||
    line.missingSerials.length > 0 ||
    line.unexpectedSerials.length > 0
  )
}

export function formatVariance(variance: number | null): string {
  if (variance === null) return '—'
  return variance > 0 ? `+${variance}` : String(variance)
}

export function countHasVariance(lines: CountLineDetail[]): boolean {
  return lines.some(lineHasVariance)
}

export interface ParsedSerials {
  serials: string[]
  duplicates: string[]
}

/** Splits pasted or scanned text on whitespace, commas and semicolons; keeps first occurrence. */
export function parseSerials(text: string): ParsedSerials {
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  const serials: string[] = []
  for (const token of text.split(/[\s,;]+/)) {
    const serial = token.trim().toUpperCase()
    if (!serial) continue
    if (seen.has(serial)) duplicates.add(serial)
    else {
      seen.add(serial)
      serials.push(serial)
    }
  }
  return { serials, duplicates: [...duplicates] }
}

export interface AdjustmentTotals {
  unitsLeaving: number
  unitsArriving: number
  quantityDelta: number
  blocked: number
}

export function summariseAdjustments(lines: CountLineDetail[]): AdjustmentTotals {
  const totals: AdjustmentTotals = { unitsLeaving: 0, unitsArriving: 0, quantityDelta: 0, blocked: 0 }
  for (const adjustment of lines.flatMap((line) => line.adjustments)) {
    if (adjustment.kind === 'BLOCKED') totals.blocked += 1
    else if (adjustment.kind === 'QUANTITY_ADJUSTMENT') totals.quantityDelta += adjustment.delta
    else if (adjustment.kind === 'MARK_MISSING') totals.unitsLeaving += 1
    else if (adjustment.kind !== 'RELOCATE') totals.unitsArriving += 1
  }
  return totals
}

export const ADJUSTMENT_KIND_LABEL: Record<CountAdjustmentKind, string> = {
  QUANTITY_ADJUSTMENT: 'Quantity adjustment',
  MARK_MISSING: 'Mark missing',
  REGISTER_FOUND: 'Register found unit',
  RELOCATE: 'Relocate unit',
  RESTORE: 'Restore unit',
  BLOCKED: 'Blocked',
}

export function describeApprovalError(status: number | undefined, message: string): string {
  if (status === 403) return `Approval not permitted: ${message}`
  if (status === 404) return 'This count no longer exists or is not visible to you.'
  if (status === 409) {
    return `This count can no longer be approved as submitted (${message}). Refresh and review it again.`
  }
  if (status === 422) return `Approval would break stock rules: ${message}`
  return message
}
