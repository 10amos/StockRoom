export type UnitStatus =
  | 'SEALED'
  | 'OPEN_BOX'
  | 'DEMO'
  | 'IN_TRANSIT'
  | 'FAULTY'
  | 'AT_SERVICE_CENTRE'
  | 'RETURNED_TO_BRAND'
  | 'SOLD'

export type SaleType = 'NEW' | 'OPEN_BOX'

export interface ProductItem {
  id: string
  sku: string
  brand: string
  category: string
  model_name: string
  variant_spec: string | null
  hsn_code: string | null
  mrp: string | number | null
  is_serialized: boolean
  is_discontinued: boolean
}

export interface MatchedUnit {
  unit_id: string
  imei_primary: string | null
  imei_secondary: string | null
  serial_number: string | null
  status: UnitStatus
  site_id: string | null
  site_code: string | null
  site_name: string | null
  product_id: string
  sku: string
  brand: string
  category: string
  model_name: string
  variant_spec: string | null
  mrp: string | number | null
  is_serialized: boolean
  is_discontinued?: boolean
  needs_correction?: boolean
  correction_reason?: string | null
  bill_number?: string | null
}

export interface ProductSearchResponse {
  items: ProductItem[]
  matchedUnits?: MatchedUnit[]
}

export interface SiteStockRow {
  site_id: string
  location_id?: string | null
  location_code?: string | null
  location_name?: string | null
  site_code: string
  site_name: string
  site_type: 'CENTRAL' | 'STORE'
  sellable_qty: number
  demo_qty: number
  faulty_qty: number
}

export interface StockBreakdownResponse {
  product: {
    id: string
    sku: string
    brand: string
    category: string
    model_name: string
    variant_spec: string | null
    is_serialized: boolean
  }
  sites: SiteStockRow[]
  inTransit: number
}

export interface UnitHistoryDetail {
  id: string
  company_id: string
  product_id: string
  site_id: string | null
  imei_primary: string | null
  imei_secondary: string | null
  serial_number: string | null
  status: UnitStatus
  needs_correction: boolean
  correction_reason: string | null
  original_purchase_date: string | null
  bill_number: string | null
  created_at: string
  updated_at: string
  sku: string
  brand: string
  model_name: string
  variant_spec: string | null
  site_code: string | null
  site_name: string | null
}

export interface UnitHistoryEvent {
  id: string
  company_id: string
  unit_id: string
  from_status: UnitStatus | null
  to_status: UnitStatus
  from_site_id: string | null
  to_site_id: string | null
  reason: string | null
  metadata: Record<string, unknown> | null
  actor_user_id: string | null
  actor_name: string | null
  created_at: string
}

export interface UnitHistoryResponse {
  unit: UnitHistoryDetail
  history: UnitHistoryEvent[]
}

export const UNIT_STATUS_LABELS: Record<UnitStatus, string> = {
  SEALED: 'Sealed',
  OPEN_BOX: 'Open Box',
  DEMO: 'Demo',
  IN_TRANSIT: 'In Transit',
  FAULTY: 'Faulty',
  AT_SERVICE_CENTRE: 'At Service Centre',
  RETURNED_TO_BRAND: 'Returned to Brand',
  SOLD: 'Sold',
}

export function formatUnitLocation(
  status: UnitStatus,
  siteCode: string | null,
  siteName: string | null,
): string {
  if (status === 'IN_TRANSIT') return 'In Transit'
  if (siteCode && siteName) return `${siteCode} · ${siteName}`
  if (siteName) return siteName
  if (siteCode) return siteCode
  return status === 'SOLD' ? 'Sold (Customer)' : 'External / Unassigned'
}

export function formatTimestamp(isoString: string): string {
  const date = new Date(isoString)
  if (Number.isNaN(date.getTime())) return isoString
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

export type ImportRowOutcome =
  | 'LOADED'
  | 'LOADED_WITH_CORRECTION'
  | 'EXCLUDED'

export type ImportRowStatusFilter = 'ALL' | ImportRowOutcome

export interface ImportBatchSummary {
  id: string
  sourceFilename: string
  fileSha256: string
  totalRows: number
  loadedCount: number
  correctedCount: number
  excludedCount: number
  createdAt: string
  idempotentReplay?: boolean
}

export interface ImportBatchRowItem {
  id: string
  rowNumber: number
  outcome: ImportRowOutcome
  detailReason: string
  rawPayload: Record<string, unknown>
  needsCorrection?: boolean
}

