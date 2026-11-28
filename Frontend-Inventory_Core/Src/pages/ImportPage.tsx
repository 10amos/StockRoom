import { useCallback, useEffect, useState } from 'react'
import type { ChangeEvent, FormEvent } from 'react'
import { ApiError, apiRequest } from '../api/client'
import { useAuth } from '../auth/useAuth'
import SiteStockChart from '../components/SiteStockChart'
import type { SiteStockValue } from '../components/SiteStockChart'
import { formatTimestamp } from '../types/inventory'
import type {
  ImportBatchRowItem,
  ImportBatchSummary,
  ImportRowOutcome,
  ImportRowStatusFilter,
} from '../types/inventory'
import './ImportPage.css'

const LAST_BATCH_STORAGE_KEY = 'stockroom.lastImportBatchId'
const PAGE_SIZE = 50
const SITE_DISTRIBUTION_CODES = [
  'CS',
  'MH',
  'AL',
  'KN2',
  'GN',
  'KN1',
  'AM',
  'HZ',
  'IN',
] as const
const SITE_CODE_ALIASES: Record<string, string> = {
  'CENTRAL STORE': 'CS',
  MAHANAGAR: 'MH',
  ALAMBAGH: 'AL',
  'KANPUR 2': 'KN2',
  'GOMTI NAGAR': 'GN',
  'KANPUR 1': 'KN1',
  AMINABAD: 'AM',
  HAZRATGANJ: 'HZ',
  'INDIRA NAGAR': 'IN',
}

const STATUS_FILTERS: ReadonlyArray<{
  value: ImportRowStatusFilter
  label: string
}> = [
  { value: 'ALL', label: 'ALL' },
  { value: 'LOADED', label: 'LOADED' },
  { value: 'LOADED_WITH_CORRECTION', label: 'LOADED_WITH_CORRECTION' },
  { value: 'EXCLUDED', label: 'EXCLUDED' },
]

const OUTCOME_LABELS: Record<ImportRowOutcome, string> = {
  LOADED: 'Loaded',
  LOADED_WITH_CORRECTION: 'Loaded w/ Correction',
  EXCLUDED: 'Excluded',
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return null
}

function pickString(
  record: Record<string, unknown> | null,
  keys: readonly string[],
): string {
  if (!record) return ''
  for (const key of keys) {
    const val = record[key]
    if (typeof val === 'string' && val.trim()) return val.trim()
    if (typeof val === 'number' && Number.isFinite(val)) return String(val)
  }
  return ''
}

function pickNumber(
  record: Record<string, unknown> | null,
  keys: readonly string[],
  fallback = 0,
): number {
  if (!record) return fallback
  for (const key of keys) {
    const val = record[key]
    if (typeof val === 'number' && Number.isFinite(val)) return val
    if (typeof val === 'string' && val.trim()) {
      const parsed = Number(val)
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return fallback
}

function isOutcome(value: unknown): value is ImportRowOutcome {
  return (
    value === 'LOADED' ||
    value === 'LOADED_WITH_CORRECTION' ||
    value === 'EXCLUDED'
  )
}

function normalizeBatch(raw: unknown): ImportBatchSummary | null {
  const root = asRecord(raw)
  if (!root) return null

  const candidate = asRecord(root.batch) ?? root
  const id = pickString(candidate, ['id', 'batchId', 'batch_id'])
  if (!id) return null

  const idempotentReplay =
    root.idempotentReplay === true ||
    root.alreadyImported === true ||
    root.deduplicated === true ||
    root.replayed === true ||
    candidate.idempotentReplay === true ||
    candidate.alreadyImported === true

  return {
    id,
    sourceFilename:
      pickString(candidate, ['sourceFilename', 'source_filename', 'filename']) ||
      'ZD_STOCK_EXPORT_19NOV.xlsx',
    fileSha256: pickString(candidate, ['fileSha256', 'file_sha256', 'sha256']),
    totalRows: pickNumber(candidate, ['totalRows', 'total_rows']),
    loadedCount: pickNumber(candidate, ['loadedCount', 'loaded_count']),
    correctedCount: pickNumber(candidate, ['correctedCount', 'corrected_count']),
    excludedCount: pickNumber(candidate, ['excludedCount', 'excluded_count']),
    createdAt: pickString(candidate, ['createdAt', 'created_at']),
    idempotentReplay,
  }
}

function normalizeRow(raw: unknown, index: number): ImportBatchRowItem | null {
  const rec = asRecord(raw)
  if (!rec) return null

  const rawOutcome = rec.outcome ?? rec.status
  const outcome: ImportRowOutcome = isOutcome(rawOutcome)
    ? rawOutcome
    : 'EXCLUDED'
  const rawPayload =
    asRecord(rec.rawPayload) ?? asRecord(rec.raw_payload) ?? {}
  const detailReason =
    pickString(rec, ['detailReason', 'detail_reason', 'reason', 'notes']) ||
    '—'
  const needsCorrection =
    rec.needsCorrection === true ||
    rec.needs_correction === true ||
    rawPayload.needs_correction === true ||
    /needs_correction|luhn|quarantined|check.?digit/i.test(detailReason)

  return {
    id: pickString(rec, ['id']) || `row-${index}`,
    rowNumber: pickNumber(rec, ['rowNumber', 'row_number'], index + 1),
    outcome,
    detailReason,
    rawPayload,
    needsCorrection,
  }
}

function canonicalSiteCode(value: string): string {
  const normalized = value.trim().toUpperCase().replace(/^Q_/, '')
  return SITE_CODE_ALIASES[normalized] ?? normalized
}

function aggregateBatchSiteValues(rows: unknown[]): SiteStockValue[] {
  const totals = new Map<string, number>(
    SITE_DISTRIBUTION_CODES.map((code) => [code, 0]),
  )

  for (const rawRow of rows) {
    const row = asRecord(rawRow)
    const rawPayload =
      asRecord(row?.rawPayload) ?? asRecord(row?.raw_payload)
    const normalized = asRecord(rawPayload?.normalized)
    const siteQuantities = normalized?.siteQuantities
    if (!Array.isArray(siteQuantities)) continue

    for (const rawSiteQuantity of siteQuantities) {
      const siteQuantity = asRecord(rawSiteQuantity)
      const rawCode = pickString(siteQuantity, ['siteCode', 'site_code'])
      if (!rawCode) continue

      const code = canonicalSiteCode(rawCode)
      if (!totals.has(code)) {
        throw new Error(
          `Import batch contains an unrecognized stock site "${rawCode}".`,
        )
      }

      const quantity = pickNumber(siteQuantity, ['quantity', 'units'])
      if (quantity < 0) {
        throw new Error(`Import batch contains negative stock for site ${code}.`)
      }
      totals.set(code, (totals.get(code) ?? 0) + quantity)
    }
  }

  return SITE_DISTRIBUTION_CODES.map((code) => ({
    code,
    units: totals.get(code) ?? 0,
  }))
}

async function loadBatchSiteValues(batchId: string): Promise<SiteStockValue[]> {
  const pageSize = 200
  const fetchPage = async (pageNumber: number): Promise<unknown[]> => {
    const response = await apiRequest<unknown>(
      `/imports/${encodeURIComponent(batchId)}/rows?limit=${pageSize}&page=${pageNumber}`,
    )
    const root = asRecord(response)
    if (!Array.isArray(root?.rows)) {
      throw new Error('Import batch rows response was missing its rows list.')
    }
    return root.rows
  }

  const firstPageResponse = await apiRequest<unknown>(
    `/imports/${encodeURIComponent(batchId)}/rows?limit=${pageSize}&page=1`,
  )
  const firstPage = asRecord(firstPageResponse)
  if (!Array.isArray(firstPage?.rows)) {
    throw new Error('Import batch rows response was missing its rows list.')
  }

  const pagination = asRecord(firstPage.pagination)
  const total = pickNumber(pagination, ['total'], firstPage.rows.length)
  const pageCount = Math.max(
    1,
    pickNumber(
      pagination,
      ['pageCount', 'page_count'],
      Math.ceil(total / pageSize),
    ),
  )
  const allRows = [...firstPage.rows]

  for (let firstPageNumber = 2; firstPageNumber <= pageCount; firstPageNumber += 4) {
    const pageNumbers = Array.from(
      { length: Math.min(4, pageCount - firstPageNumber + 1) },
      (_, index) => firstPageNumber + index,
    )
    const nextPages = await Promise.all(pageNumbers.map(fetchPage))
    allRows.push(...nextPages.flat())
  }

  return aggregateBatchSiteValues(allRows)
}

function extractRowDetails(row: ImportBatchRowItem) {
  const payload = row.rawPayload
  const brand = pickString(payload, ['BRAND', 'brand', 'Brand'])
  const category = pickString(payload, ['CAT', 'cat', 'CATEGORY', 'category'])
  const model = pickString(payload, [
    'MODEL',
    'model',
    'MODEL NAME',
    'model_name',
    'modelName',
    'ITEM',
    'SKU',
    'sku',
  ])
  const sku = pickString(payload, ['SKU', 'sku'])
  const imei1 = pickString(payload, [
    'IMEI',
    'IMEI 1',
    'IMEI1',
    'imei_primary',
    'imeiPrimary',
    'imei',
  ])
  const imei2 = pickString(payload, [
    'IMEI 2',
    'IMEI2',
    'imei_secondary',
    'imeiSecondary',
  ])
  const serial = pickString(payload, [
    'SERIAL',
    'SERIAL NO',
    'SERIAL_NO',
    'serial_number',
    'serialNumber',
  ])
  const mrp = pickString(payload, ['MRP', 'mrp'])
  const demo = pickString(payload, ['DEMO', 'demo'])
  const dist = pickString(payload, ['DIST', 'dist', 'DISTRIBUTOR', 'distributor'])

  return {
    brand,
    category,
    model,
    sku,
    imei1,
    imei2,
    serial,
    mrp,
    demo,
    dist,
  }
}

function escapeCsvCell(value: string): string {
  const safe = value.replace(/\r?\n/g, ' ')
  if (/[",]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`
  }
  return safe
}

async function computeFileSha256(file: File): Promise<string> {
  if (!window.crypto?.subtle) return ''
  const buffer = await file.arrayBuffer()
  const hashBuffer = await window.crypto.subtle.digest('SHA-256', buffer)
  return Array.from(new Uint8Array(hashBuffer))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}

export default function ImportPage() {
  const { user } = useAuth()

  const canTriggerImport =
    user?.role === 'ADMINISTRATOR' || user?.role === 'CENTRAL_STORE'
  const isViewer = user?.role === 'VIEWER'

  const [selectedFile, setSelectedFile] = useState<File | null>(null)
  const [selectedFileSha256, setSelectedFileSha256] = useState('')
  const [isImporting, setIsImporting] = useState(false)
  const [importError, setImportError] = useState('')
  const [importNotice, setImportNotice] = useState('')

  const [recentBatches, setRecentBatches] = useState<ImportBatchSummary[]>([])
  const [activeBatch, setActiveBatch] = useState<ImportBatchSummary | null>(null)
  const [batchSiteValues, setBatchSiteValues] = useState<{
    batchId: string
    values: SiteStockValue[]
  } | null>(null)
  const [siteValuesError, setSiteValuesError] = useState<{
    batchId: string
    message: string
  } | null>(null)
  const [batchIdInput, setBatchIdInput] = useState(() => {
    return window.localStorage.getItem(LAST_BATCH_STORAGE_KEY) ?? ''
  })

  const [statusFilter, setStatusFilter] = useState<ImportRowStatusFilter>('ALL')
  const [searchInput, setSearchInput] = useState('')
  const [appliedSearch, setAppliedSearch] = useState('')
  const [page, setPage] = useState(1)

  const [rows, setRows] = useState<ImportBatchRowItem[]>([])
  const [totalMatchingRows, setTotalMatchingRows] = useState(0)
  const [totalPages, setTotalPages] = useState(1)
  const [isLoadingRows, setIsLoadingRows] = useState(false)
  const [rowsError, setRowsError] = useState('')
  const [expandedRowId, setExpandedRowId] = useState<string | null>(null)
  const [isExportingCsv, setIsExportingCsv] = useState(false)

  const fetchBatchRows = useCallback(
    async (
      targetBatchId: string,
      nextStatus: ImportRowStatusFilter,
      nextSearch: string,
      nextPage: number,
    ) => {
      const trimmedBatchId = targetBatchId.trim()
      if (!trimmedBatchId) return

      setIsLoadingRows(true)
      setRowsError('')

      try {
        const params = new URLSearchParams()
        params.set('status', nextStatus === 'ALL' ? '' : nextStatus)
        params.set('search', nextSearch.trim())
        params.set('page', String(nextPage))

        const response = await apiRequest<unknown>(
          `/imports/${encodeURIComponent(trimmedBatchId)}/rows?${params.toString()}`,
        )

        const root = asRecord(response)
        const rawList = Array.isArray(response)
          ? response
          : Array.isArray(root?.rows)
            ? root.rows
            : Array.isArray(root?.items)
              ? root.items
              : []

        const normalizedRows = rawList
          .map((item, idx) => normalizeRow(item, idx))
          .filter((item): item is ImportBatchRowItem => item !== null)

        const maybeBatch = normalizeBatch(root?.batch ?? root?.summary)
        if (maybeBatch) {
          setActiveBatch((prev) =>
            prev?.id === maybeBatch.id
              ? { ...maybeBatch, idempotentReplay: prev.idempotentReplay }
              : maybeBatch,
          )
        } else {
          setActiveBatch((prev) =>
            prev?.id === trimmedBatchId
              ? prev
              : {
                  id: trimmedBatchId,
                  sourceFilename: 'Legacy Import Batch',
                  fileSha256: '',
                  totalRows: pickNumber(root, ['totalRows', 'total_rows']),
                  loadedCount: pickNumber(root, ['loadedCount', 'loaded_count']),
                  correctedCount: pickNumber(root, [
                    'correctedCount',
                    'corrected_count',
                  ]),
                  excludedCount: pickNumber(root, [
                    'excludedCount',
                    'excluded_count',
                  ]),
                  createdAt: '',
                },
          )
        }

        const totalCount = pickNumber(
          root,
          ['total', 'totalCount', 'total_count'],
          normalizedRows.length,
        )
        const serverPageSize = pickNumber(
          root,
          ['pageSize', 'page_size', 'limit'],
          PAGE_SIZE,
        )
        const computedTotalPages = Math.max(
          1,
          pickNumber(
            root,
            ['totalPages', 'total_pages'],
            Math.ceil(totalCount / Math.max(1, serverPageSize)),
          ),
        )

        setRows(normalizedRows)
        setTotalMatchingRows(totalCount)
        setTotalPages(computedTotalPages)
        window.localStorage.setItem(LAST_BATCH_STORAGE_KEY, trimmedBatchId)
      } catch (err) {
        setRows([])
        setRowsError(
          err instanceof Error
            ? err.message
            : 'Unable to load row-by-row import audit report.',
        )
      } finally {
        setIsLoadingRows(false)
      }
    },
    [],
  )

  useEffect(() => {
    let cancelled = false
    const storedBatchId = window.localStorage.getItem(LAST_BATCH_STORAGE_KEY)

    apiRequest<unknown>('/imports')
      .then((res) => {
        if (cancelled) return
        const root = asRecord(res)
        const rawBatches = Array.isArray(res)
          ? res
          : Array.isArray(root?.items)
            ? root.items
            : Array.isArray(root?.batches)
              ? root.batches
              : []

        const parsedBatches = rawBatches
          .map((item) => normalizeBatch(item))
          .filter((item): item is ImportBatchSummary => item !== null)

        setRecentBatches(parsedBatches)

        const preferredBatch =
          parsedBatches.find((b) => b.id === storedBatchId) ?? parsedBatches[0]

        if (preferredBatch) {
          setActiveBatch(preferredBatch)
          setBatchIdInput(preferredBatch.id)
          void fetchBatchRows(preferredBatch.id, 'ALL', '', 1)
        } else if (storedBatchId) {
          void fetchBatchRows(storedBatchId, 'ALL', '', 1)
        }
      })
      .catch((err) => {
        if (cancelled) return
        // If batch listing endpoint is unavailable (404), fall back quietly to stored batch ID.
        if (err instanceof ApiError && err.status === 404) {
          if (storedBatchId) {
            void fetchBatchRows(storedBatchId, 'ALL', '', 1)
          }
          return
        }
        if (storedBatchId) {
          void fetchBatchRows(storedBatchId, 'ALL', '', 1)
        }
      })

    return () => {
      cancelled = true
    }
  }, [fetchBatchRows])

  const activeBatchId = activeBatch?.id ?? ''

  useEffect(() => {
    let cancelled = false
    if (!activeBatchId) return

    void loadBatchSiteValues(activeBatchId)
      .then((values) => {
        if (cancelled) return
        setBatchSiteValues({ batchId: activeBatchId, values })
        setSiteValuesError(null)
      })
      .catch((error: unknown) => {
        if (cancelled) return
        setSiteValuesError({
          batchId: activeBatchId,
          message:
            error instanceof Error
              ? error.message
              : 'Unable to load site stock distribution for this batch.',
        })
      })

    return () => {
      cancelled = true
    }
  }, [activeBatchId])

  async function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0] ?? null
    setSelectedFile(file)
    setImportError('')
    setImportNotice('')

    if (!file) {
      setSelectedFileSha256('')
      return
    }

    try {
      const sha256 = await computeFileSha256(file)
      setSelectedFileSha256(sha256)
    } catch {
      setSelectedFileSha256('')
    }
  }

  async function handleRunImport(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!canTriggerImport) return

    setImportError('')
    setImportNotice('')

    if (!selectedFile) {
      setImportError(
        'Select ZD_STOCK_EXPORT_19NOV.xlsx (or a legacy workbook) before running the import.',
      )
      return
    }

    setIsImporting(true)
    try {
      const formData = new FormData()
      formData.append('file', selectedFile)
      if (selectedFileSha256) {
        formData.append('fileSha256', selectedFileSha256)
      }

      const response = await apiRequest<unknown>('/imports/legacy', {
        method: 'POST',
        body: formData,
      })

      const batch = normalizeBatch(response)
      if (!batch) {
        throw new Error('The import completed but did not return a valid batch summary.')
      }

      const matchedExistingSha =
        Boolean(batch.idempotentReplay) ||
        recentBatches.some(
          (existing) =>
            existing.fileSha256 &&
            batch.fileSha256 &&
            existing.fileSha256 === batch.fileSha256,
        )

      const updatedBatch: ImportBatchSummary = {
        ...batch,
        fileSha256: batch.fileSha256 || selectedFileSha256,
        idempotentReplay: matchedExistingSha,
      }

      setActiveBatch(updatedBatch)
      setBatchIdInput(updatedBatch.id)
      setRecentBatches((prev) => [
        updatedBatch,
        ...prev.filter((item) => item.id !== updatedBatch.id),
      ])

      setStatusFilter('ALL')
      setSearchInput('')
      setAppliedSearch('')
      setPage(1)

      setImportNotice(
        matchedExistingSha
          ? `Idempotent replay detected (SHA-256 ${updatedBatch.fileSha256.slice(0, 12)}… already imported). Opening balances were not double-loaded.`
          : `Import batch completed for ${updatedBatch.sourceFilename} (${updatedBatch.totalRows.toLocaleString()} source rows reconciled).`,
      )

      await fetchBatchRows(updatedBatch.id, 'ALL', '', 1)
    } catch (err) {
      setImportError(
        err instanceof Error ? err.message : 'Legacy import failed.',
      )
    } finally {
      setIsImporting(false)
    }
  }

  function handleSelectBatch(nextBatchId: string) {
    setBatchIdInput(nextBatchId)
    const found = recentBatches.find((b) => b.id === nextBatchId) ?? null
    if (found) setActiveBatch(found)
    setStatusFilter('ALL')
    setSearchInput('')
    setAppliedSearch('')
    setPage(1)
    setExpandedRowId(null)
    void fetchBatchRows(nextBatchId, 'ALL', '', 1)
  }

  function handleLoadBatchById(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!batchIdInput.trim()) return
    setStatusFilter('ALL')
    setSearchInput('')
    setAppliedSearch('')
    setPage(1)
    setExpandedRowId(null)
    void fetchBatchRows(batchIdInput, 'ALL', '', 1)
  }

  function handleStatusChange(nextStatus: ImportRowStatusFilter) {
    setStatusFilter(nextStatus)
    setPage(1)
    setExpandedRowId(null)
    if (activeBatch) {
      void fetchBatchRows(activeBatch.id, nextStatus, appliedSearch, 1)
    }
  }

  function handleSearchSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setAppliedSearch(searchInput.trim())
    setPage(1)
    setExpandedRowId(null)
    if (activeBatch) {
      void fetchBatchRows(activeBatch.id, statusFilter, searchInput.trim(), 1)
    }
  }

  function handleClearSearch() {
    setSearchInput('')
    setAppliedSearch('')
    setPage(1)
    setExpandedRowId(null)
    if (activeBatch) {
      void fetchBatchRows(activeBatch.id, statusFilter, '', 1)
    }
  }

  function handlePageChange(nextPage: number) {
    if (!activeBatch || nextPage < 1 || nextPage > totalPages) return
    setPage(nextPage)
    setExpandedRowId(null)
    void fetchBatchRows(activeBatch.id, statusFilter, appliedSearch, nextPage)
  }

  async function handleExportCsv() {
    if (!activeBatch) return
    setIsExportingCsv(true)
    setRowsError('')

    try {
      const allRows: ImportBatchRowItem[] = []
      const pagesToFetch = Math.max(1, totalPages)

      for (let currentPage = 1; currentPage <= pagesToFetch; currentPage += 1) {
        const params = new URLSearchParams()
        params.set('status', statusFilter === 'ALL' ? '' : statusFilter)
        params.set('search', appliedSearch)
        params.set('page', String(currentPage))

        const response = await apiRequest<unknown>(
          `/imports/${encodeURIComponent(activeBatch.id)}/rows?${params.toString()}`,
        )
        const root = asRecord(response)
        const rawList = Array.isArray(response)
          ? response
          : Array.isArray(root?.rows)
            ? root.rows
            : Array.isArray(root?.items)
              ? root.items
              : []

        const normalized = rawList
          .map((item, idx) => normalizeRow(item, idx))
          .filter((item): item is ImportBatchRowItem => item !== null)

        allRows.push(...normalized)
        if (normalized.length === 0) break
      }

      const headers = [
        'Row Number',
        'Outcome',
        'Quarantined (needs_correction)',
        'Brand',
        'Category',
        'Model',
        'SKU',
        'IMEI 1',
        'IMEI 2',
        'Serial Number',
        'Distributor',
        'MRP',
        'Demo Flag',
        'Disposition / Correction Notes',
      ]

      const csvLines = [
        headers.map(escapeCsvCell).join(','),
        ...allRows.map((row) => {
          const info = extractRowDetails(row)
          return [
            String(row.rowNumber),
            row.outcome,
            row.needsCorrection ? 'YES' : 'NO',
            info.brand,
            info.category,
            info.model,
            info.sku,
            info.imei1,
            info.imei2,
            info.serial,
            info.dist,
            info.mrp,
            info.demo,
            row.detailReason,
          ]
            .map(escapeCsvCell)
            .join(',')
        }),
      ]

      const blob = new Blob([csvLines.join('\r\n')], {
        type: 'text/csv;charset=utf-8;',
      })
      const url = window.URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      const baseName = activeBatch.sourceFilename.replace(/\.[^.]+$/, '')
      anchor.href = url
      anchor.download = `${baseName}_audit_${statusFilter.toLowerCase()}.csv`
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      window.URL.revokeObjectURL(url)
    } catch (err) {
      setRowsError(
        err instanceof Error ? err.message : 'Unable to export audit CSV.',
      )
    } finally {
      setIsExportingCsv(false)
    }
  }

  const accountedTotal = activeBatch
    ? activeBatch.loadedCount +
      activeBatch.correctedCount +
      activeBatch.excludedCount
    : 0
  const isReconciled = Boolean(
    activeBatch && accountedTotal === activeBatch.totalRows,
  )
  const totalSafe = activeBatch && activeBatch.totalRows > 0 ? activeBatch.totalRows : 1
  const loadedPct = activeBatch
    ? (activeBatch.loadedCount / totalSafe) * 100
    : 0
  const correctedPct = activeBatch
    ? (activeBatch.correctedCount / totalSafe) * 100
    : 0
  const excludedPct = activeBatch
    ? (activeBatch.excludedCount / totalSafe) * 100
    : 0
  const currentBatchSiteValues =
    activeBatch && batchSiteValues?.batchId === activeBatch.id
      ? batchSiteValues.values
      : null
  const currentSiteValuesError =
    activeBatch && siteValuesError?.batchId === activeBatch.id
      ? siteValuesError.message
      : ''
  const isLoadingSiteValues = Boolean(
    activeBatch && currentBatchSiteValues === null && !currentSiteValuesError,
  )

  return (
    <section className="import-page">
      <div className="import-heading">
        <div>
          <p className="eyebrow">StockRoom</p>
          <h1>Legacy import &amp; row-by-row audit report</h1>
          <p className="import-subtitle">
            Idempotent opening-balance import for{' '}
            <span className="mono">ZD_STOCK_EXPORT_19NOV.xlsx</span> with full
            row reconciliation.
          </p>
        </div>

        <span
          className={
            isViewer ? 'import-role-pill readonly' : 'import-role-pill'
          }
        >
          {canTriggerImport
            ? `${user?.role} · Import & Audit`
            : 'VIEWER · Read-only audit report'}
        </span>
      </div>

      {canTriggerImport ? (
        <section aria-label="Upload and run legacy import" className="import-card">
          <div className="import-card-header">
            <div>
              <h2>Run legacy workbook import</h2>
              <p className="import-card-hint">
                Submits <span className="mono">multipart/form-data</span> to{' '}
                <span className="mono">POST /api/v1/imports/legacy</span>.
                Re-running the same SHA-256 returns the original batch without
                double-loading stock.
              </p>
            </div>
          </div>

          <form className="import-runner-form" onSubmit={(e) => void handleRunImport(e)}>
            <div className="import-file-field">
              <label htmlFor="legacy-workbook-file">
                Workbook file (ZD_STOCK_EXPORT_19NOV.xlsx)
              </label>
              <input
                accept=".xlsx,.xls,.csv"
                className="import-file-input"
                id="legacy-workbook-file"
                onChange={(e) => void handleFileChange(e)}
                type="file"
              />
            </div>

            <button
              className="primary-button compact-btn"
              disabled={isImporting || !selectedFile}
              type="submit"
            >
              {isImporting ? 'Importing workbook…' : 'Run Legacy Import'}
            </button>
          </form>

          {selectedFile && (
            <div className="import-file-meta">
              <span>
                File: <strong>{selectedFile.name}</strong> (
                {(selectedFile.size / 1024).toFixed(1)} KB)
              </span>
              {selectedFileSha256 && (
                <span>
                  SHA-256: <span className="mono">{selectedFileSha256}</span>
                </span>
              )}
            </div>
          )}

          <p className="import-idempotency-note">
            Idempotency guard: batches are keyed by{' '}
            <span className="mono">(company_id, file_sha256)</span>. Re-submitting
            an unchanged export file is safe and never duplicates opening
            balances.
          </p>

          {importError && (
            <div className="inline-alert error" role="alert" style={{ marginTop: 10 }}>
              {importError}
            </div>
          )}

          {importNotice && (
            <div className="inline-alert success" role="status" style={{ marginTop: 10 }}>
              {importNotice}
            </div>
          )}
        </section>
      ) : (
        <div className="inline-alert warning" role="status">
          <strong>Read-only audit access:</strong> Your role ({user?.role}) can
          inspect reconciliation summaries, filter row outcomes, and export CSV
          audit reports, while import execution is restricted to{' '}
          <span className="mono">ADMINISTRATOR</span> and{' '}
          <span className="mono">CENTRAL_STORE</span>.
        </div>
      )}

      <section aria-label="Select import batch" className="import-card">
        <div className="batch-selector-bar">
          {recentBatches.length > 0 && (
            <div className="batch-select-group">
              <label>
                <span>Recent import batches</span>
                <select
                  onChange={(e) => handleSelectBatch(e.target.value)}
                  value={activeBatch?.id ?? ''}
                >
                  {recentBatches.map((batch) => (
                    <option key={batch.id} value={batch.id}>
                      {batch.sourceFilename} · {batch.totalRows} rows
                      {batch.createdAt
                        ? ` · ${formatTimestamp(batch.createdAt)}`
                        : ''}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}

          <form
            className="batch-select-group"
            onSubmit={handleLoadBatchById}
          >
            <label>
              <span>Inspect batch by ID</span>
              <input
                onChange={(e) => setBatchIdInput(e.target.value)}
                placeholder="Paste import batch UUID…"
                type="text"
                value={batchIdInput}
              />
            </label>
            <button
              className="secondary-button compact-btn"
              disabled={!batchIdInput.trim() || isLoadingRows}
              type="submit"
            >
              Load Audit
            </button>
          </form>
        </div>
      </section>

      <SiteStockChart
        error={currentSiteValuesError}
        isLoading={isLoadingSiteValues}
        sourceLabel={
          activeBatch
            ? `${activeBatch.sourceFilename} · normalized site quantities`
            : undefined
        }
        values={activeBatch ? currentBatchSiteValues ?? [] : undefined}
      />

      {activeBatch && (
        <section
          aria-label="Import reconciliation summary"
          className="import-card reconcile-banner"
        >
          <div className="import-card-header">
            <div>
              <h2>
                Reconciliation Summary
                {activeBatch.idempotentReplay && (
                  <span className="badge badge-warning">
                    Idempotent Replay (No Double-Load)
                  </span>
                )}
              </h2>
              <div className="reconcile-meta-row">
                <span>
                  Source: <strong>{activeBatch.sourceFilename}</strong>
                </span>
                <span>
                  Batch ID: <span className="mono">{activeBatch.id}</span>
                </span>
                {activeBatch.fileSha256 && (
                  <span>
                    SHA-256:{' '}
                    <span className="mono" title={activeBatch.fileSha256}>
                      {activeBatch.fileSha256.slice(0, 16)}…
                    </span>
                  </span>
                )}
                {activeBatch.createdAt && (
                  <span>Imported: {formatTimestamp(activeBatch.createdAt)}</span>
                )}
              </div>
            </div>

            <span
              className={
                isReconciled ? 'reconcile-badge ok' : 'reconcile-badge warn'
              }
            >
              {isReconciled
                ? `Reconciled (${accountedTotal.toLocaleString()} / ${activeBatch.totalRows.toLocaleString()})`
                : `Check Sum (${accountedTotal.toLocaleString()} vs ${activeBatch.totalRows.toLocaleString()})`}
            </span>
          </div>

          <div className="reconcile-grid">
            <div className="reconcile-stat">
              <span>Total Source Rows</span>
              <strong>{activeBatch.totalRows.toLocaleString()}</strong>
              <small>Workbook rows evaluated (e.g. 2,148)</small>
            </div>

            <div className="reconcile-stat loaded">
              <span>Loaded</span>
              <strong>{activeBatch.loadedCount.toLocaleString()}</strong>
              <small>Clean rows committed without fixes</small>
            </div>

            <div className="reconcile-stat corrected">
              <span>Loaded with Correction</span>
              <strong>{activeBatch.correctedCount.toLocaleString()}</strong>
              <small>
                Normalized CAT/BRAND/DIST, clamped negative qty, missing/zero MRP,
                DEMO flags (1/Y/1 at HZ), or quarantined IMEIs (needs_correction)
              </small>
            </div>

            <div className="reconcile-stat excluded">
              <span>Excluded</span>
              <strong>{activeBatch.excludedCount.toLocaleString()}</strong>
              <small>Rows skipped with explicit audit reason</small>
            </div>
          </div>

          <div className="reconcile-bar" aria-hidden="true">
            <div
              className="reconcile-bar-loaded"
              style={{ width: `${loadedPct}%` }}
            />
            <div
              className="reconcile-bar-corrected"
              style={{ width: `${correctedPct}%` }}
            />
            <div
              className="reconcile-bar-excluded"
              style={{ width: `${excludedPct}%` }}
            />
          </div>

          <div className="reconcile-equation">
            <span>
              <strong>Equation:</strong> Total Source Rows (
              {activeBatch.totalRows.toLocaleString()}) = Loaded (
              {activeBatch.loadedCount.toLocaleString()}) + Loaded with
              Correction ({activeBatch.correctedCount.toLocaleString()}) +
              Excluded ({activeBatch.excludedCount.toLocaleString()})
            </span>
          </div>
        </section>
      )}

      <section aria-label="Row-by-row audit report" className="import-card">
        <div className="import-card-header">
          <div>
            <h2>
              Row-by-Row Audit Report{' '}
              <span className="count-pill">
                {totalMatchingRows.toLocaleString()}
              </span>
            </h2>
            <p className="import-card-hint">
              Inspect every source row&apos;s outcome, normalization notes, and
              quarantine status.
            </p>
          </div>

          <button
            className="secondary-button compact-btn"
            disabled={!activeBatch || totalMatchingRows === 0 || isExportingCsv}
            onClick={() => void handleExportCsv()}
            type="button"
          >
            {isExportingCsv ? 'Exporting CSV…' : 'Export CSV'}
          </button>
        </div>

        <div className="audit-controls">
          <div className="filter-tabs" role="group" aria-label="Filter by row disposition">
            {STATUS_FILTERS.map((filter) => (
              <button
                aria-pressed={statusFilter === filter.value}
                className={
                  statusFilter === filter.value
                    ? 'filter-tab active'
                    : 'filter-tab'
                }
                key={filter.value}
                onClick={() => handleStatusChange(filter.value)}
                type="button"
              >
                {filter.label}
              </button>
            ))}
          </div>

          <form className="audit-search-group" onSubmit={handleSearchSubmit}>
            <input
              aria-label="Search by row number, model, or serial/IMEI"
              className="audit-search-input"
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search row #, model, or serial/IMEI…"
              type="search"
              value={searchInput}
            />
            <button className="primary-button compact-btn" type="submit">
              Filter
            </button>
            {appliedSearch && (
              <button
                className="ghost-button compact-btn"
                onClick={handleClearSearch}
                type="button"
              >
                Clear
              </button>
            )}
          </form>
        </div>

        {rowsError && (
          <div className="inline-alert error" role="alert" style={{ marginBottom: 10 }}>
            {rowsError}
          </div>
        )}

        {!activeBatch && !isLoadingRows ? (
          <p className="panel-status">
            {canTriggerImport
              ? 'Upload ZD_STOCK_EXPORT_19NOV.xlsx above or enter a batch ID to inspect the row-by-row audit report.'
              : 'No import batch selected yet. Enter a batch ID above to inspect the read-only audit report.'}
          </p>
        ) : isLoadingRows ? (
          <p className="panel-status">Loading row-by-row audit records…</p>
        ) : rows.length === 0 ? (
          <p className="panel-status">
            No audit rows matched the current filter
            {appliedSearch ? ` for "${appliedSearch}"` : ''}.
          </p>
        ) : (
          <>
            <div className="audit-table-wrap">
              <table className="audit-table">
                <thead>
                  <tr>
                    <th>Row #</th>
                    <th>Outcome</th>
                    <th>Model / Brand / Cat</th>
                    <th>IMEI / Serial</th>
                    <th>Disposition &amp; Correction Notes</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => {
                    const details = extractRowDetails(row)
                    const isExpanded = expandedRowId === row.id
                    const hasPayload = Object.keys(row.rawPayload).length > 0

                    return (
                      <tr key={row.id}>
                        <td className="row-num-cell mono">#{row.rowNumber}</td>
                        <td>
                          <div className="outcome-stack">
                            <span
                              className={`outcome-badge outcome-${row.outcome.toLowerCase()}`}
                            >
                              {OUTCOME_LABELS[row.outcome]}
                            </span>
                            {row.needsCorrection && (
                              <span
                                className="badge badge-warning"
                                title="Flagged needs_correction = true"
                              >
                                needs_correction
                              </span>
                            )}
                          </div>
                        </td>
                        <td>
                          <div>
                            <strong>
                              {[details.brand, details.model]
                                .filter(Boolean)
                                .join(' ') || '—'}
                            </strong>
                          </div>
                          <div className="model-option-meta">
                            {[
                              details.category && `CAT: ${details.category}`,
                              details.sku && `SKU: ${details.sku}`,
                              details.dist && `DIST: ${details.dist}`,
                              details.mrp && `MRP: ${details.mrp}`,
                              details.demo && `DEMO: ${details.demo}`,
                            ]
                              .filter(Boolean)
                              .join(' · ') || 'No item metadata'}
                          </div>
                        </td>
                        <td className="mono">
                          {details.imei1 && <div>IMEI1: {details.imei1}</div>}
                          {details.imei2 && <div>IMEI2: {details.imei2}</div>}
                          {details.serial && <div>SN: {details.serial}</div>}
                          {!details.imei1 && !details.imei2 && !details.serial && (
                            <span className="zero">—</span>
                          )}
                        </td>
                        <td>
                          <div>{row.detailReason}</div>
                          {hasPayload && (
                            <button
                              className="payload-toggle"
                              onClick={() =>
                                setExpandedRowId(isExpanded ? null : row.id)
                              }
                              type="button"
                            >
                              {isExpanded ? 'Hide raw row' : 'Inspect raw row'}
                            </button>
                          )}
                          {isExpanded && (
                            <pre className="raw-payload-pre">
                              {JSON.stringify(row.rawPayload, null, 2)}
                            </pre>
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>

            <div className="audit-pagination">
              <span>
                Page <strong>{page}</strong> of <strong>{totalPages}</strong> (
                {totalMatchingRows.toLocaleString()} matching rows)
              </span>

              <div className="pagination-buttons">
                <button
                  className="ghost-button compact-btn"
                  disabled={page <= 1 || isLoadingRows}
                  onClick={() => handlePageChange(page - 1)}
                  type="button"
                >
                  Previous
                </button>
                <button
                  className="ghost-button compact-btn"
                  disabled={page >= totalPages || isLoadingRows}
                  onClick={() => handlePageChange(page + 1)}
                  type="button"
                >
                  Next
                </button>
              </div>
            </div>
          </>
        )}
      </section>
    </section>
  )
}
