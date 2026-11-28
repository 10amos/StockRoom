import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent, KeyboardEvent } from 'react'
import { ApiError, apiRequest } from '../api/client'
import { useAuth } from '../auth/useAuth'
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
  const [isLoading, setIsLoading] = useState(true)
  const [isSubmitting, setIsSubmitting] = useState(false)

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
    setSelectedProductId('')
    setQuantity('1')
    resetLineBatch()
  }

  function handleProductChange(productId: string) {
    const line = selectedPo?.lines.find((item) => item.productId === productId)
    setSelectedProductId(productId)
    setQuantity(line ? String(Math.min(1, line.orderedQty - line.receivedQty)) : '1')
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
    setQuantity((current) =>
      String(Math.max(Number(current) || 0, nextUnits.length)),
    )
    setUnitError('')
    return true
  }

  function handleScannerKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== 'Enter') return
    event.preventDefault()
    if (addIdentifiers(scannerValue)) setScannerValue('')
  }

  function updateUnit(index: number, field: keyof UnitDraft, value: string) {
    setUnits((current) =>
      current.map((unit, unitIndex) =>
        unitIndex === index ? { ...unit, [field]: value } : unit,
      ),
    )
  }

  function removeUnit(index: number) {
    setUnits((current) => current.filter((_, unitIndex) => unitIndex !== index))
    setUnitError('')
  }

  const quantityIsValid =
    Number.isInteger(parsedQuantity) &&
    parsedQuantity > 0 &&
    parsedQuantity <= remainingQty
  const unitsAreValid =
    !selectedLine?.isSerialized ||
    (units.length === parsedQuantity &&
      units.every(
        (unit) => unit.imeiPrimary.trim() || unit.serialNumber.trim(),
      ))
  const canSubmit =
    Boolean(selectedPo && selectedLine) &&
    quantityIsValid &&
    unitsAreValid &&
    !isSubmitting

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setReceiptError('')
    setReceiptResult(null)
    if (!selectedPo || !selectedLine || !canSubmit) return

    setIsSubmitting(true)
    try {
      const result = await apiRequest<ReceiptResponse>('/receipts', {
        method: 'POST',
        body: JSON.stringify({
          poId: selectedPo.id,
          productId: selectedLine.productId,
          quantity: parsedQuantity,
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
      setUnits([])
      setScannerValue('')
      setBulkValue('')
      setDistributorValue('')
      setQuantity('1')
      setSelectedProductId('')
      setUnitError('')

      const refreshedOrders = await loadPurchaseOrders()
      if (refreshedOrders && !refreshedOrders.some((po) => po.id === selectedPo.id)) {
        setSelectedPoId('')
      }
    } catch (error) {
      setReceiptError(getErrorMessage(error))
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <section className="receipts-page">
      <header className="receipts-heading">
        <div>
          <p className="eyebrow">Receiving</p>
          <h1>Receiving &amp; PO Workbench</h1>
          <p className="receipts-subtitle">
            {user?.companyCode} · Record incoming purchase order stock
          </p>
        </div>
        <span className="workbench-tag">Purchase orders</span>
      </header>

      {loadError && (
        <div className="receipt-banner error" role="alert">
          Could not load purchase orders: {loadError}
          <button type="button" onClick={() => void loadPurchaseOrders()}>
            Retry
          </button>
        </div>
      )}
      {receiptError && (
        <div className="receipt-banner error" role="alert">
          {receiptError}
        </div>
      )}
      {receiptResult && (
        <div className="receipt-banner success" role="status">
          Received {receiptResult.receivedQty} unit
          {receiptResult.receivedQty === 1 ? '' : 's'} successfully. Total
          received on this PO line: {receiptResult.totalReceivedQty}.
        </div>
      )}
      {receiptResult?.reconciliation && (
        <section className="reconciliation-panel" aria-live="polite">
          <div className="reconciliation-heading">
            <h2>Distributor list reconciliation</h2>
            <span>
              {receiptResult.reconciliation.missingFromScan.length === 0 &&
              receiptResult.reconciliation.extraInScan.length === 0
                ? 'All identifiers matched'
                : 'Review differences'}
            </span>
          </div>
          <div className="reconciliation-columns">
            <div>
              <strong>
                Missing from scan (
                {receiptResult.reconciliation.missingFromScan.length})
              </strong>
              <p>
                {receiptResult.reconciliation.missingFromScan.join(', ') || 'None'}
              </p>
            </div>
            <div>
              <strong>
                Extra in scan ({receiptResult.reconciliation.extraInScan.length})
              </strong>
              <p>
                {receiptResult.reconciliation.extraInScan.join(', ') || 'None'}
              </p>
            </div>
          </div>
        </section>
      )}

      <form className="receipt-workbench" onSubmit={handleSubmit}>
        <section className="receipt-panel order-panel">
          <div className="panel-title-row">
            <div>
              <p className="step-label">Step 1</p>
              <h2>Select purchase order and line</h2>
            </div>
            {selectedPo && (
              <span className={`po-status ${selectedPo.status.toLowerCase()}`}>
                {selectedPo.status}
              </span>
            )}
          </div>

          <div className="selection-grid">
            <label className="field">
              <span>Open / partial purchase order</span>
              <select
                disabled={isLoading || purchaseOrders.length === 0 || isSubmitting}
                onChange={(event) => handlePoChange(event.target.value)}
                value={selectedPoId}
              >
                <option value="">
                  {isLoading ? 'Loading purchase orders…' : 'Select a PO'}
                </option>
                {purchaseOrders.map((po) => (
                  <option key={po.id} value={po.id}>
                    {po.poNumber} · {po.supplierName} · {po.siteCode}
                  </option>
                ))}
              </select>
            </label>

            <label className="field">
              <span>PO line product</span>
              <select
                disabled={!selectedPo || isSubmitting}
                onChange={(event) => handleProductChange(event.target.value)}
                value={selectedProductId}
              >
                <option value="">Select a product line</option>
                {selectedPo?.lines.map((line) => (
                  <option key={line.productId} value={line.productId}>
                    {line.sku} · {line.brand} {line.modelName}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {selectedPo && (
            <p className="po-context">
              Supplier <strong>{selectedPo.supplierName}</strong>
              <span aria-hidden="true">·</span>
              Destination <strong>{selectedPo.siteCode} — {selectedPo.siteName}</strong>
            </p>
          )}

          {selectedLine && (
            <div className="line-summary">
              <div>
                <span>Ordered</span>
                <strong>{selectedLine.orderedQty}</strong>
              </div>
              <div>
                <span>Already received</span>
                <strong>{selectedLine.receivedQty}</strong>
              </div>
              <div className="remaining">
                <span>Remaining</span>
                <strong>{remainingQty}</strong>
              </div>
              <div>
                <span>Tracking</span>
                <strong>{selectedLine.isSerialized ? 'Serialized' : 'Quantity'}</strong>
              </div>
            </div>
          )}
        </section>

        {selectedLine && (
          <>
            <section className="receipt-panel quantity-panel">
              <div className="panel-title-row">
                <div>
                  <p className="step-label">Step 2</p>
                  <h2>Receive quantity</h2>
                </div>
                <span className="remaining-hint">Up to {remainingQty} remaining</span>
              </div>
              <div className="quantity-row">
                <label className="field quantity-field">
                  <span>Quantity to receive</span>
                  <input
                    max={remainingQty}
                    min={1}
                    onChange={(event) => setQuantity(event.target.value)}
                    required
                    type="number"
                    value={quantity}
                  />
                </label>
                <p>
                  This receipt cannot exceed the remaining ordered quantity.
                </p>
              </div>
              {selectedLine.isSerialized && (
                <div className="serial-entry">
                  <div className="serial-entry-heading">
                    <div>
                      <p className="step-label">Step 3</p>
                      <h2>Scan unit identifiers</h2>
                    </div>
                    <span className="unit-count">
                      {units.length} / {quantityIsValid ? parsedQuantity : '—'} units
                    </span>
                  </div>
                  <label className="field scanner-field">
                    <span>Scanner / serial entry · press Enter to add</span>
                    <input
                      autoComplete="off"
                      onChange={(event) => setScannerValue(event.target.value)}
                      onKeyDown={handleScannerKeyDown}
                      placeholder="Scan IMEI or type a serial number"
                      ref={scannerInputRef}
                      value={scannerValue}
                    />
                  </label>
                  <div className="bulk-entry">
                    <label className="field">
                      <span>Bulk paste · one identifier per line or comma-separated</span>
                      <textarea
                        onChange={(event) => setBulkValue(event.target.value)}
                        placeholder={'Paste serials or IMEIs here'}
                        rows={2}
                        value={bulkValue}
                      />
                    </label>
                    <button
                      className="secondary-button"
                      onClick={() => {
                        if (addIdentifiers(bulkValue)) setBulkValue('')
                      }}
                      type="button"
                    >
                      Add identifiers
                    </button>
                  </div>
                  {unitError && (
                    <p className="inline-error" role="alert">
                      {unitError}
                    </p>
                  )}
                  {units.length > 0 && (
                    <div className="unit-list-wrap">
                      <table className="unit-list">
                        <thead>
                          <tr>
                            <th scope="col">#</th>
                            <th scope="col">Primary IMEI</th>
                            <th scope="col">Secondary IMEI</th>
                            <th scope="col">Serial number</th>
                            <th scope="col">IMEI check</th>
                            <th scope="col">
                              <span className="visually-hidden">Remove</span>
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {units.map((unit, index) => {
                            const hasPrimaryImei = Boolean(unit.imeiPrimary.trim())
                            const needsCorrection =
                              (hasPrimaryImei && !isValidImei(unit.imeiPrimary.trim())) ||
                              (selectedLine.category === 'MOBILE' && !hasPrimaryImei)
                            return (
                              <tr key={`${index}-${unit.imeiPrimary}-${unit.serialNumber}`}>
                                <td>{index + 1}</td>
                                <td>
                                  <input
                                    aria-label={`Unit ${index + 1} primary IMEI`}
                                    onChange={(event) =>
                                      updateUnit(index, 'imeiPrimary', event.target.value)
                                    }
                                    value={unit.imeiPrimary}
                                  />
                                </td>
                                <td>
                                  <input
                                    aria-label={`Unit ${index + 1} secondary IMEI`}
                                    onChange={(event) =>
                                      updateUnit(index, 'imeiSecondary', event.target.value)
                                    }
                                    value={unit.imeiSecondary}
                                  />
                                </td>
                                <td>
                                  <input
                                    aria-label={`Unit ${index + 1} serial number`}
                                    onChange={(event) =>
                                      updateUnit(index, 'serialNumber', event.target.value)
                                    }
                                    value={unit.serialNumber}
                                  />
                                </td>
                                <td>
                                  <span
                                    className={
                                      needsCorrection
                                        ? 'imei-check invalid'
                                        : hasPrimaryImei
                                          ? 'imei-check valid'
                                          : 'imei-check neutral'
                                    }
                                  >
                                    {needsCorrection
                                      ? 'Needs correction'
                                      : hasPrimaryImei
                                        ? 'Valid'
                                        : 'Serial only'}
                                  </span>
                                </td>
                                <td>
                                  <button
                                    aria-label={`Remove unit ${index + 1}`}
                                    className="remove-unit"
                                    onClick={() => removeUnit(index)}
                                    type="button"
                                  >
                                    ×
                                  </button>
                                </td>
                              </tr>
                            )
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                  <p className="helper-text">
                    The 15-digit Luhn check is a preview only. The server remains
                    authoritative and will flag invalid IMEIs for correction.
                  </p>
                </div>
              )}
              {selectedLine.isSerialized && (
                <div className="distributor-entry">
                  <label className="field">
                    <span>Distributor serial / IMEI list (optional)</span>
                    <textarea
                      onChange={(event) => setDistributorValue(event.target.value)}
                      placeholder="Paste the distributor list, separated by commas or new lines"
                      rows={2}
                      value={distributorValue}
                    />
                  </label>
                  {distributorList.length > 0 && (
                    <span className="list-count">
                      {distributorList.length} identifiers to reconcile
                    </span>
                  )}
                </div>
              )}
            </section>

            <footer className="receipt-actions">
              <p>
                {selectedLine.isSerialized
                  ? 'Scanned unit count must match the receive quantity.'
                  : 'Quantity-tracked stock will be added to the destination site.'}
              </p>
              <button
                className="submit-receipt"
                disabled={!canSubmit}
                type="submit"
              >
                {isSubmitting ? 'Recording receipt…' : 'Record receipt'}
              </button>
            </footer>
          </>
        )}
      </form>
    </section>
  )
}
