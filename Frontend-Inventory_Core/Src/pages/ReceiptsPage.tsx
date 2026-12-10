import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent, KeyboardEvent } from 'react'
import { Link } from 'react-router-dom'
import { ApiError, apiRequest } from '../api/client'
import { useAuth } from '../auth/useAuth'
import LedgerReceiptForm from '../components/LedgerReceiptForm'
import './ReceiptsPage.css'

interface PurchaseOrderLine {
  productId: string
  sku: string
  brand: string
  modelName: string
  variantSpec: string | null
  category: string
  isSerialized: boolean
  orderedQty: number
  receivedQty: number
}

interface PurchaseOrder {
  id: string
  poNumber: string
  supplierName: string
  status: 'OPEN' | 'PARTIAL'
  siteId: string
  siteCode: string
  siteName: string
  lines: PurchaseOrderLine[]
}

interface UnitDraft {
  imeiPrimary: string
  imeiSecondary: string
  serialNumber: string
}

interface Reconciliation {
  missingFromScan: string[]
  extraInScan: string[]
}

interface ReceiptResponse {
  poId: string
  receivedQty: number
  totalReceivedQty: number
  units: Array<{
    id: string
    imei_primary: string | null
    imei_secondary: string | null
    serial_number: string | null
    status: string
    needs_correction: boolean
  }>
  reconciliation?: Reconciliation | null
}

interface CommittedReceiptItem {
  id: string
  poNumber: string
  supplierName: string
  count: number
  time: string
}

const EMPTY_UNIT: UnitDraft = {
  imeiPrimary: '',
  imeiSecondary: '',
  serialNumber: '',
}

function isValidImei(value: string): boolean {
  if (!/^\d{15}$/.test(value)) return false

  const sum = value.split('').reduce((total, character, index) => {
    let digit = Number(character)
    if (index % 2 === 1) {
      digit *= 2
      if (digit > 9) digit -= 9
    }
    return total + digit
  }, 0)

  return sum % 10 === 0
}

function makeUnitDraft(identifier: string): UnitDraft {
  if (/^\d{14,16}$/.test(identifier)) {
    return { ...EMPTY_UNIT, imeiPrimary: identifier }
  }
  return { ...EMPTY_UNIT, serialNumber: identifier }
}

function parseIdentifierList(value: string): string[] {
  return value
    .split(/[,\r\n]+/)
    .map((identifier) => identifier.trim())
    .filter(Boolean)
}

function getErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 422) {
      return `Over-PO receipt blocked: ${error.message}`
    }
    if (error.status === 409) {
      return `Duplicate serial or IMEI: ${error.message}`
    }
    if (error.status === 403) {
      return `Site permission denied: ${error.message}`
    }
  }
  return error instanceof Error ? error.message : 'Unable to submit receipt.'
}

export default function ReceiptsPage() {
  const { user } = useAuth()
  const scannerInputRef = useRef<HTMLInputElement | null>(null)
  const toastTimerRef = useRef<number | null>(null)

  const [purchaseOrders, setPurchaseOrders] = useState<PurchaseOrder[]>([])
  const [selectedPoId, setSelectedPoId] = useState('')
  const [selectedProductId, setSelectedProductId] = useState('')
  const [quantity, setQuantity] = useState('1')
  const [units, setUnits] = useState<UnitDraft[]>([])
  const [scannerValue, setScannerValue] = useState('')
  const [bulkValue, setBulkValue] = useState('')
  const [distributorValue, setDistributorValue] = useState('')
  const [unitError, setUnitError] = useState('')
  const [receiptError, setReceiptError] = useState('')
  const [loadError, setLoadError] = useState('')
  const [receiptResult, setReceiptResult] = useState<ReceiptResponse | null>(
    null,
  )
  const [recentReceipts, setRecentReceipts] = useState<CommittedReceiptItem[]>(
    [],
  )
  const [isLoading, setIsLoading] = useState(true)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [toastMessage, setToastMessage] = useState('')

  const showToast = useCallback((message: string) => {
    setToastMessage(message)
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current)
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToastMessage('')
      toastTimerRef.current = null
    }, 2600)
  }, [])

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current)
      }
    }
  }, [])

  const selectedPo = purchaseOrders.find((po) => po.id === selectedPoId)
  const selectedLine = selectedPo?.lines.find(
    (line) => line.productId === selectedProductId,
  )
  const remainingQty = selectedLine
    ? Math.max(0, selectedLine.orderedQty - selectedLine.receivedQty)
    : 0
  const parsedQuantity = Number(quantity)
  const distributorList = useMemo(
    () => parseIdentifierList(distributorValue),
    [distributorValue],
  )

  const fetchPurchaseOrders = useCallback(async () => {
    const response = await apiRequest<{ items: PurchaseOrder[] }>(
      '/receipts/purchase-orders',
    )
    return response.items
  }, [])

  useEffect(() => {
    let active = true
    fetchPurchaseOrders()
      .then((items) => {
        if (!active) return
        setPurchaseOrders(items)
        if (items[0]) {
          setSelectedPoId(items[0].id)
          if (items[0].lines[0]) {
            setSelectedProductId(items[0].lines[0].productId)
          }
        }
        setLoadError('')
      })
      .catch((error: unknown) => {
        if (!active) return
        setLoadError(
          error instanceof Error
            ? error.message
            : 'Unable to load open purchase orders.',
        )
      })
      .finally(() => {
        if (active) setIsLoading(false)
      })

    return () => {
      active = false
    }
  }, [fetchPurchaseOrders])

  const loadPurchaseOrders = useCallback(async () => {
    setIsLoading(true)
    setLoadError('')
    try {
      const items = await fetchPurchaseOrders()
      setPurchaseOrders(items)
      return items
    } catch (error) {
      setLoadError(
        error instanceof Error
          ? error.message
          : 'Unable to load open purchase orders.',
      )
      return null
    } finally {
      setIsLoading(false)
    }
  }, [fetchPurchaseOrders])

  useEffect(() => {
    if (selectedLine?.isSerialized) {
      window.requestAnimationFrame(() => scannerInputRef.current?.focus())
    }
  }, [selectedLine?.isSerialized, selectedLine?.productId])

  function resetLineBatch() {
    setUnits([])
    setScannerValue('')
    setBulkValue('')
    setDistributorValue('')
    setUnitError('')
    setReceiptError('')
    setReceiptResult(null)
  }

  function handlePoChange(poId: string) {
    setSelectedPoId(poId)
    const nextPo = purchaseOrders.find((po) => po.id === poId)
    setSelectedProductId(nextPo?.lines[0]?.productId ?? '')
    setQuantity('1')
    resetLineBatch()
  }

  function handleProductChange(productId: string) {
    const line = selectedPo?.lines.find((item) => item.productId === productId)
    setSelectedProductId(productId)
    setQuantity(
      line ? String(Math.min(1, line.orderedQty - line.receivedQty)) : '1',
    )
    resetLineBatch()
  }

  function addIdentifiers(value: string): boolean {
    if (!selectedLine?.isSerialized) return false
    const identifiers = parseIdentifierList(value)
    if (identifiers.length === 0) {
      setUnitError('Enter or paste at least one serial or IMEI.')
      return false
    }
    if (units.length + identifiers.length > remainingQty) {
      setUnitError(
        `This line has room for ${remainingQty} more unit${remainingQty === 1 ? '' : 's'}.`,
      )
      return false
    }

    const nextUnits = [...units, ...identifiers.map(makeUnitDraft)]
    setUnits(nextUnits)
    setQuantity(String(nextUnits.length))
    setUnitError('')
    showToast(`Added ${identifiers.length} unit${identifiers.length === 1 ? '' : 's'} to receipt`)
    return true
  }

  function handleScannerSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (addIdentifiers(scannerValue)) {
      setScannerValue('')
      scannerInputRef.current?.focus()
    }
  }

  function handleScannerKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== 'Enter') return
    event.preventDefault()
    if (addIdentifiers(scannerValue)) {
      setScannerValue('')
    }
  }

  function removeUnit(index: number) {
    const nextUnits = units.filter((_, unitIndex) => unitIndex !== index)
    setUnits(nextUnits)
    if (selectedLine?.isSerialized) {
      setQuantity(String(Math.max(1, nextUnits.length)))
    }
    setUnitError('')
    showToast('Removed unit from draft receipt')
  }

  const effectiveDelta = selectedLine?.isSerialized
    ? units.length
    : Number.isInteger(parsedQuantity) && parsedQuantity > 0
      ? parsedQuantity
      : 0

  const quantityIsValid =
    Number.isInteger(parsedQuantity) &&
    parsedQuantity > 0 &&
    parsedQuantity <= remainingQty
  const unitsAreValid =
    !selectedLine?.isSerialized ||
    (units.length > 0 &&
      units.length <= remainingQty &&
      units.every(
        (unit) => unit.imeiPrimary.trim() || unit.serialNumber.trim(),
      ))
  const canSubmit =
    Boolean(selectedPo && selectedLine) &&
    (selectedLine?.isSerialized ? unitsAreValid : quantityIsValid) &&
    !isSubmitting

  async function handleCommitReceipt() {
    setReceiptError('')
    setReceiptResult(null)
    if (!selectedPo || !selectedLine || !canSubmit) return

    const qtyToSend = selectedLine.isSerialized ? units.length : parsedQuantity

    setIsSubmitting(true)
    try {
      const result = await apiRequest<ReceiptResponse>('/receipts', {
        method: 'POST',
        body: JSON.stringify({
          poId: selectedPo.id,
          productId: selectedLine.productId,
          quantity: qtyToSend,
          units: selectedLine.isSerialized
            ? units.map((unit) => ({
                ...(unit.imeiPrimary.trim()
                  ? { imeiPrimary: unit.imeiPrimary.trim() }
                  : {}),
                ...(unit.imeiSecondary.trim()
                  ? { imeiSecondary: unit.imeiSecondary.trim() }
                  : {}),
                ...(unit.serialNumber.trim()
                  ? { serialNumber: unit.serialNumber.trim() }
                  : {}),
              }))
            : [],
          distributorList,
        }),
      })

      setReceiptResult(result)
      setRecentReceipts((prev) => [
        {
          id: `${selectedPo.id}-${Date.now()}`,
          poNumber: selectedPo.poNumber,
          supplierName: selectedPo.supplierName,
          count: result.receivedQty,
          time: 'Just now',
        },
        ...prev,
      ])
      setUnits([])
      setScannerValue('')
      setBulkValue('')
      showToast(
        `Committed ${selectedPo.poNumber} (+${result.receivedQty} units posted)`,
      )

      const updatedOrders = await loadPurchaseOrders()
      const refreshedPo = updatedOrders?.find((po) => po.id === selectedPo.id)
      if (!refreshedPo) {
        setSelectedPoId('')
        setSelectedProductId('')
      } else if (
        !refreshedPo.lines.some(
          (line) => line.productId === selectedLine.productId,
        )
      ) {
        setSelectedProductId(refreshedPo.lines[0]?.productId ?? '')
      }
    } catch (error) {
      setReceiptError(getErrorMessage(error))
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <section className="rc-page">
      {/* Page Title Header */}
      <header className="rc-header">
        <div>
          <h1 className="rc-title">PO &amp; Supplier Receiving</h1>
          <p className="rc-subtitle">
            {user?.companyCode} · Scan incoming serialized stock against
            purchase orders and post directly to the Central Store ledger.
          </p>
        </div>

        <span className="rc-badge-warning">
          <span aria-hidden="true" className="rc-badge-dot" />
          <span>
            {selectedPo
              ? `${selectedPo.poNumber} • ${selectedPo.status}`
              : 'NO PO SELECTED'}
          </span>
        </span>
      </header>

      {selectedPo && (
        <Link className="rc-btn-secondary" to={`/receipts/purchase-orders/${selectedPo.id}`}>
          Open multi-line PO receiving
        </Link>
      )}

      <LedgerReceiptForm />

      {loadError && (
        <div className="rc-alert rc-alert--error" role="alert">
          <span>Could not load purchase orders: {loadError}</span>
          <button
            className="rc-btn-secondary"
            onClick={() => void loadPurchaseOrders()}
            type="button"
          >
            Retry
          </button>
        </div>
      )}

      {receiptError && (
        <div className="rc-alert rc-alert--error" role="alert">
          {receiptError}
        </div>
      )}

      {receiptResult && (
        <div className="rc-alert rc-alert--success" role="status">
          <span>
            Receipt committed: <strong>+{receiptResult.receivedQty}</strong>{' '}
            units posted (Total received: {receiptResult.totalReceivedQty}).
          </span>
          {receiptResult.reconciliation && (
            <span className="rc-mono">
              Missing: {receiptResult.reconciliation.missingFromScan.length} ·
              Extra: {receiptResult.reconciliation.extraInScan.length}
            </span>
          )}
        </div>
      )}

      {/* 60/40 Two-Column Split */}
      <div className="rc-split-grid">
        {/* Left Column (60%): New Goods Receipt Card */}
        <section aria-label="New Goods Receipt" className="rc-card">
          <header className="rc-card-header">
            <div className="rc-card-title-row">
              <span aria-hidden="true" className="rc-icon-primary">
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <polyline points="22 12 16 12 14 15 10 15 8 12 2 12" />
                  <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
                </svg>
              </span>
              <h2 className="rc-card-title">New Goods Receipt</h2>
            </div>
            <span className="rc-mono rc-card-sub">
              {selectedPo ? `${selectedPo.siteCode} · ${selectedPo.poNumber}` : 'Select PO'}
            </span>
          </header>

          {/* 4-Field Receipt Metadata Grid */}
          <div className="rc-meta-grid">
            <label className="rc-field">
              <span className="rc-label">Purchase Order</span>
              <select
                className="rc-select"
                disabled={isLoading}
                onChange={(e) => handlePoChange(e.target.value)}
                value={selectedPoId}
              >
                <option value="">Select open PO…</option>
                {purchaseOrders.map((po) => (
                  <option key={po.id} value={po.id}>
                    {po.poNumber} · {po.supplierName} ({po.status})
                  </option>
                ))}
              </select>
            </label>

            <label className="rc-field">
              <span className="rc-label">PO Line / Product</span>
              <select
                className="rc-select"
                disabled={!selectedPo}
                onChange={(e) => handleProductChange(e.target.value)}
                value={selectedProductId}
              >
                <option value="">Select line…</option>
                {selectedPo?.lines.map((line) => (
                  <option key={line.productId} value={line.productId}>
                    {line.sku} · {line.brand} {line.modelName} (
                    {line.receivedQty}/{line.orderedQty})
                  </option>
                ))}
              </select>
            </label>

            <label className="rc-field">
              <span className="rc-label">Destination Site</span>
              <input
                className="rc-input"
                readOnly
                type="text"
                value={
                  selectedPo
                    ? `${selectedPo.siteName} [${selectedPo.siteCode}]`
                    : '—'
                }
              />
            </label>

            <label className="rc-field">
              <span className="rc-label">
                {selectedLine?.isSerialized
                  ? 'Supplier'
                  : `Quantity (Max ${remainingQty})`}
              </span>
              {selectedLine?.isSerialized ? (
                <input
                  className="rc-input"
                  readOnly
                  type="text"
                  value={selectedPo?.supplierName ?? '—'}
                />
              ) : (
                <input
                  className="rc-input rc-input--mono"
                  disabled={!selectedLine}
                  max={remainingQty}
                  min={1}
                  onChange={(e) => setQuantity(e.target.value)}
                  type="number"
                  value={quantity}
                />
              )}
            </label>
          </div>

          {/* High-Focus Barcode Scanner Input */}
          {selectedLine?.isSerialized && (
            <form className="rc-scan-bar" onSubmit={handleScannerSubmit}>
              <label
                className="rc-scan-input-wrap"
                htmlFor="receive-scan-input"
              >
                <span className="sr-only">
                  Scan IMEI or Barcode to Receive
                </span>
                <span aria-hidden="true" className="rc-scan-icon">
                  <svg
                    width="18"
                    height="18"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M3 7V5a2 2 0 0 1 2-2h2" />
                    <path d="M17 3h2a2 2 0 0 1 2 2v2" />
                    <path d="M21 17v2a2 2 0 0 1-2 2h-2" />
                    <path d="M7 21H5a2 2 0 0 1-2-2v-2" />
                    <rect width="5" height="5" x="7" y="7" rx="1" />
                    <rect width="5" height="5" x="12" y="12" rx="1" />
                  </svg>
                </span>
                <input
                  autoFocus
                  className="rc-scan-input"
                  id="receive-scan-input"
                  onChange={(e) => setScannerValue(e.target.value)}
                  onKeyDown={handleScannerKeyDown}
                  placeholder={`Scan IMEI / Barcode to Receive (remaining: ${remainingQty})...`}
                  ref={scannerInputRef}
                  type="text"
                  value={scannerValue}
                />
              </label>
              <button className="rc-btn-secondary" type="submit">
                + Add Unit
              </button>
            </form>
          )}

          {unitError && (
            <div className="rc-alert rc-alert--error" role="alert">
              {unitError}
            </div>
          )}

          {/* Scanned Items Table */}
          {selectedLine?.isSerialized && (
            <div className="rc-table-wrap">
              <table className="rc-table">
                <thead>
                  <tr>
                    <th scope="col">IMEI / Serial</th>
                    <th scope="col">Product &amp; Variant</th>
                    <th scope="col">Item Code</th>
                    <th scope="col">Status</th>
                    <th className="right" scope="col">
                      Remove
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {units.length === 0 ? (
                    <tr>
                      <td className="rc-empty-cell" colSpan={5}>
                        No IMEIs scanned yet. Focus the scanner input above to
                        begin receiving ({remainingQty} remaining on PO line).
                      </td>
                    </tr>
                  ) : (
                    units.map((unit, idx) => {
                      const idVal = unit.imeiPrimary || unit.serialNumber
                      const luhnOk =
                        !unit.imeiPrimary || isValidImei(unit.imeiPrimary)

                      return (
                        <tr
                          className={
                            idx === units.length - 1
                              ? 'rc-row-insert'
                              : undefined
                          }
                          key={`${idVal}-${idx}`}
                        >
                          <td className="rc-mono">{idVal}</td>
                          <td>
                            {selectedLine.brand} {selectedLine.modelName}
                            {selectedLine.variantSpec
                              ? ` · ${selectedLine.variantSpec}`
                              : ''}
                          </td>
                          <td className="rc-mono rc-card-sub">
                            {selectedLine.sku}
                          </td>
                          <td>
                            <span
                              className={
                                luhnOk
                                  ? 'rc-badge-success'
                                  : 'rc-badge-warning'
                              }
                            >
                              <span
                                aria-hidden="true"
                                className="rc-badge-dot"
                              />
                              <span>{luhnOk ? 'Valid' : 'Check Digit'}</span>
                            </span>
                          </td>
                          <td className="right">
                            <button
                              aria-label={`Remove ${idVal}`}
                              className="rc-remove-btn"
                              onClick={() => removeUnit(idx)}
                              type="button"
                            >
                              <svg
                                aria-hidden="true"
                                width="16"
                                height="16"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              >
                                <path d="M3 6h18" />
                                <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
                                <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
                              </svg>
                            </button>
                          </td>
                        </tr>
                      )
                    })
                  )}
                </tbody>
              </table>
            </div>
          )}

          {/* Optional Bulk Paste & Distributor Reconciliation */}
          {selectedLine?.isSerialized && (
            <details className="rc-details-toggle">
              <summary>
                Bulk Paste IMEIs / Distributor List Reconciliation
              </summary>
              <div className="rc-meta-grid" style={{ marginTop: '12px' }}>
                <label className="rc-field">
                  <span className="rc-label">
                    Bulk Paste Serials / IMEIs (newline or comma)
                  </span>
                  <textarea
                    className="rc-textarea rc-textarea--mono"
                    onChange={(e) => setBulkValue(e.target.value)}
                    placeholder="Paste IMEI list..."
                    rows={3}
                    value={bulkValue}
                  />
                  <button
                    className="rc-btn-secondary"
                    onClick={() => {
                      if (addIdentifiers(bulkValue)) setBulkValue('')
                    }}
                    type="button"
                  >
                    Append Bulk List
                  </button>
                </label>

                <label className="rc-field">
                  <span className="rc-label">
                    Distributor Manifest List (optional)
                  </span>
                  <textarea
                    className="rc-textarea rc-textarea--mono"
                    onChange={(e) => setDistributorValue(e.target.value)}
                    placeholder="Paste supplier manifest IMEIs..."
                    rows={3}
                    value={distributorValue}
                  />
                  <span className="rc-card-sub">
                    {distributorList.length} manifest identifiers queued for
                    reconciliation
                  </span>
                </label>
              </div>
            </details>
          )}
        </section>

        {/* Right Column (40%): Sticky Receipt Summary + Recent Receipts */}
        <div className="rc-right-col">
          <aside
            aria-label="Receipt Summary"
            className="rc-card rc-summary-card"
          >
            <header className="rc-card-header">
              <h2 className="rc-card-title">Receipt Summary</h2>
              <span className="rc-mono rc-card-sub">
                {selectedPo
                  ? `${selectedPo.siteCode} · ${selectedPo.poNumber}`
                  : '—'}
              </span>
            </header>

            <div className="rc-summary-box">
              <div className="rc-summary-row">
                <span className="rc-card-sub">Total Items Scanned</span>
                <div>
                  <span className="rc-kpi-val">{effectiveDelta}</span>{' '}
                  <span className="rc-card-sub">units</span>
                </div>
              </div>
            </div>

            <div className="rc-summary-box">
              <div className="rc-summary-row">
                <span className="rc-label" style={{ fontSize: '11px', textTransform: 'uppercase', color: 'var(--rc-on-surface-variant)' }}>
                  Net Ledger Preview
                </span>
                <span className="rc-badge-success rc-mono">
                  +{effectiveDelta} units
                </span>
              </div>
              <div className="rc-summary-row rc-summary-divider">
                <span className="rc-card-sub">PO Line Received</span>
                <span className="rc-mono" style={{ fontSize: '12px' }}>
                  {selectedLine
                    ? `${selectedLine.receivedQty} → ${selectedLine.receivedQty + effectiveDelta} / ${selectedLine.orderedQty}`
                    : '—'}
                </span>
              </div>
            </div>

            <button
              className="rc-btn-primary"
              disabled={!canSubmit}
              onClick={() => void handleCommitReceipt()}
              type="button"
            >
              <svg
                aria-hidden="true"
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M12 5v14" />
                <path d="M5 12h14" />
              </svg>
              <span>
                {isSubmitting
                  ? 'Posting Receipt…'
                  : 'Commit Receipt & Post Ledger'}
              </span>
            </button>
          </aside>

          {/* Recent Receipts List Card */}
          <section aria-label="Recent Receipts" className="rc-card">
            <header className="rc-card-header">
              <h2 className="rc-card-title" style={{ fontSize: '13px' }}>
                Recent Receipts
              </h2>
              <span className="rc-card-sub">Committed GRNs</span>
            </header>

            {recentReceipts.length === 0 ? (
              <p className="rc-card-sub" style={{ margin: 0 }}>
                No receipts committed in this session yet.
              </p>
            ) : (
              <ul className="rc-recent-list">
                {recentReceipts.map((r) => (
                  <li className="rc-recent-item" key={r.id}>
                    <div className="rc-recent-meta">
                      <div className="rc-recent-codes">
                        <span className="rc-mono" style={{ fontSize: '12px' }}>
                          {r.poNumber}
                        </span>
                      </div>
                      <span className="rc-card-sub">
                        {r.supplierName} •{' '}
                        <span className="rc-mono">{r.count} units</span> •{' '}
                        {r.time}
                      </span>
                    </div>
                    <button
                      className="rc-btn-secondary"
                      onClick={() => {
                        window.print()
                        showToast(`Queued A4 GRN print for ${r.poNumber}`)
                      }}
                      type="button"
                    >
                      Print A4 GRN
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </div>

      {toastMessage && (
        <div aria-live="polite" className="rc-toast" role="status">
          <span aria-hidden="true" className="rc-toast-icon">
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
              <polyline points="22 4 12 14.01 9 11.01" />
            </svg>
          </span>
          <span>{toastMessage}</span>
        </div>
      )}
    </section>
  )
}
