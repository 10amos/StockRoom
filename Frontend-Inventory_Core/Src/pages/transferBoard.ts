export type TransferStatus = 'draft' | 'dispatched' | 'received'
export type TransferAction = 'dispatch' | 'receive'

export interface TransferListItem {
  id: string
  transferNo: string
  status: TransferStatus
  fromSiteId: string
  fromSiteCode: string
  toSiteId: string
  toSiteCode: string
  vehicleRef: string | null
  quantity: number
  stockInTransit: number
  updatedAt: string
  sourceLocations: string[]
  destinationLocation: string | null
}

export interface TransferDetailItem {
  transferItemId: string
  productId: string
  unitId: string | null
  dispatchedQty: number
  receivedQty: number | null
  sku: string
  brand: string
  modelName: string
  variantSpec: string | null
  isSerialized: boolean
  imeiPrimary: string | null
  imeiSecondary: string | null
  serialNumber: string | null
  unitStatus: string | null
}

export interface TransferDetail {
  transfer: {
    id: string
    transferNo: string
    status: TransferStatus
    fromSiteCode: string
    toSiteCode: string
    stockInTransit: number
    managerNote: string | null
  }
  items: TransferDetailItem[]
}

export interface TransferFilters {
  status: TransferStatus | ''
  fromSiteId: string
  toSiteId: string
  location: string
}

export const EMPTY_FILTERS: TransferFilters = { status: '', fromSiteId: '', toSiteId: '', location: '' }

export const STATUS_LABEL: Record<TransferStatus, string> = {
  draft: 'Draft',
  dispatched: 'Dispatched',
  received: 'Received',
}

/** Only the next valid step is offered for each status. */
export function nextAction(status: TransferStatus): TransferAction | null {
  if (status === 'draft') return 'dispatch'
  if (status === 'dispatched') return 'receive'
  return null
}

export function filterTransfers(items: TransferListItem[], filters: TransferFilters): TransferListItem[] {
  const location = filters.location.trim().toLowerCase()
  return items.filter(
    (item) =>
      (!filters.status || item.status === filters.status) &&
      (!filters.fromSiteId || item.fromSiteId === filters.fromSiteId) &&
      (!filters.toSiteId || item.toSiteId === filters.toSiteId) &&
      (!location ||
        item.sourceLocations.some((name) => name.toLowerCase().includes(location)) ||
        (item.destinationLocation ?? '').toLowerCase().includes(location)),
  )
}

export function summariseTransit(items: TransferListItem[]): { units: number; transfers: number } {
  const inTransit = items.filter((item) => item.status === 'dispatched')
  return {
    units: inTransit.reduce((sum, item) => sum + item.stockInTransit, 0),
    transfers: inTransit.length,
  }
}

const DISPATCHABLE_UNIT_STATUSES = ['AVAILABLE', 'SEALED']

export function identifierOf(item: TransferDetailItem): string {
  return item.imeiPrimary ?? item.serialNumber ?? item.imeiSecondary ?? item.unitId ?? ''
}

/** Units that the server would refuse to dispatch (demo, open-box, faulty, already moved...). */
export function dispatchBlockers(items: TransferDetailItem[]): string[] {
  return items
    .filter((item) => item.unitId && !DISPATCHABLE_UNIT_STATUSES.includes(item.unitStatus ?? ''))
    .map((item) => {
      const status = item.unitStatus ?? 'UNKNOWN'
      const hint =
        status === 'DEMO' || status === 'OPEN_BOX'
          ? 'demo and open-box units cannot be dispatched as new stock'
          : status === 'FAULTY'
            ? 'faulty units must go through service'
            : 'it is no longer in available stock'
      return `${identifierOf(item)} is ${status}: ${hint}.`
    })
}

export function matchesSerial(item: TransferDetailItem, entered: string): boolean {
  const value = entered.trim().toUpperCase()
  if (!value) return false
  return [item.imeiPrimary, item.imeiSecondary, item.serialNumber].some(
    (identifier) => identifier?.toUpperCase() === value,
  )
}

export interface ReceiveLineState {
  /** serialized lines: the scanned identifier; quantity lines use `quantity` */
  scanned: string
  notReceived: boolean
  quantity: string
}

export type ReceiveLineResult =
  | { ok: true; receivedQty: number }
  | { ok: false; message: string }

export function evaluateReceiveLine(item: TransferDetailItem, state: ReceiveLineState): ReceiveLineResult {
  if (item.isSerialized || item.unitId) {
    if (state.notReceived) return { ok: true, receivedQty: 0 }
    if (!state.scanned.trim()) return { ok: false, message: 'Scan the serial/IMEI or mark the unit as not received.' }
    if (!matchesSerial(item, state.scanned)) {
      return { ok: false, message: 'Scanned serial/IMEI does not match the dispatched unit.' }
    }
    return { ok: true, receivedQty: 1 }
  }
  const quantity = Number(state.quantity)
  if (!Number.isInteger(quantity) || quantity < 0) return { ok: false, message: 'Enter a whole number.' }
  if (quantity > item.dispatchedQty) {
    return { ok: false, message: `Cannot receive more than the ${item.dispatchedQty} dispatched.` }
  }
  return { ok: true, receivedQty: quantity }
}

export function buildReceivePayload(
  items: TransferDetailItem[],
  states: Record<string, ReceiveLineState>,
  managerNote: string,
): { payload: { managerNote?: string; items: Array<{ transferItemId: string; receivedQty: number }> } | null; errors: Record<string, string>; needsNote: boolean } {
  const errors: Record<string, string> = {}
  const lines: Array<{ transferItemId: string; receivedQty: number }> = []
  let shortfall = false
  for (const item of items) {
    const result = evaluateReceiveLine(item, states[item.transferItemId] ?? { scanned: '', notReceived: false, quantity: String(item.dispatchedQty) })
    if (!result.ok) {
      errors[item.transferItemId] = result.message
      continue
    }
    if (result.receivedQty < item.dispatchedQty) shortfall = true
    lines.push({ transferItemId: item.transferItemId, receivedQty: result.receivedQty })
  }
  if (Object.keys(errors).length > 0) return { payload: null, errors, needsNote: shortfall }
  if (shortfall && !managerNote.trim()) return { payload: null, errors, needsNote: true }
  return {
    payload: { ...(managerNote.trim() ? { managerNote: managerNote.trim() } : {}), items: lines },
    errors,
    needsNote: shortfall,
  }
}

/** Status codes where the transfer's state changed under the user, so data must be reloaded. */
export function isStaleTransition(status: number | undefined): boolean {
  return status === 404 || status === 409
}

export function describeTransitionError(action: TransferAction, status: number | undefined, message: string): string {
  const verb = action === 'dispatch' ? 'dispatched' : 'received'
  if (status === 409) {
    return `This transfer can't be ${verb} right now — it was probably changed by someone else, or a unit's state changed. The list has been refreshed. (${message})`
  }
  if (status === 400) return `The ${action} request was rejected: ${message}`
  if (status === 403) return `You don't have access to ${action} at this site: ${message}`
  if (status === 404) return 'This transfer no longer exists or is not visible to you. The list has been refreshed.'
  if (status === 422) return `A manager note is required for a shortfall: ${message}`
  return message
}
