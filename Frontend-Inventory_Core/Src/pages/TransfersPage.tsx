import { useEffect, useMemo, useState } from 'react'
import type { FormEvent } from 'react'
import { ApiError, apiRequest } from '../api/client'
import { useAuth } from '../auth/useAuth'
import { useRealtime, useRealtimeEvent } from '../realtime/SocketProvider'
import './TransfersPage.css'

type TransferMode = 'dispatch' | 'receive'

interface SiteOption {
  id: string
  code: string
  name: string
  siteType: 'CENTRAL' | 'STORE'
}

interface ProductOption {
  id: string
  sku: string
  brand: string
  category: string
  model_name: string
  variant_spec: string | null
  is_serialized: boolean
}

interface AvailableUnit {
  unitId: string
  productId: string
  imeiPrimary: string | null
  imeiSecondary: string | null
  serialNumber: string | null
  sku: string
  brand: string
  modelName: string
}

interface DispatchLine {
  productId: string
  unitId: string
  quantity: string
}

interface TransferItem {
  transferItemId: string
  productId: string
  unitId: string | null
  dispatchedQty: number
  receivedQty: number | null
  discrepancyNote: string | null
  sku: string
  brand: string
  modelName: string
  variantSpec: string | null
  isSerialized: boolean
  imeiPrimary: string | null
  imeiSecondary: string | null
  serialNumber: string | null
}

interface TransferDetails {
  transfer: {
    id: string
    transferNo: string
    status: 'IN_TRANSIT' | 'RECEIVED' | 'PARTIAL_DISCREPANCY'
    vehicleRef: string | null
    fromSiteId: string
    fromSiteCode: string
    fromSiteName: string
    toSiteId: string
    toSiteCode: string
    toSiteName: string
    managerNote: string | null
  }
  items: TransferItem[]
}

interface PrintNote {
  transferNo: string
  fromSite: string
  toSite: string
  vehicleRef: string
  items: Array<{
    label: string
    quantity: number
    identifiers: string
  }>
}

const EMPTY_LINE: DispatchLine = { productId: '', unitId: '', quantity: '1' }

function getIdentifier(unit: AvailableUnit): string {
  return unit.imeiPrimary || unit.serialNumber || unit.imeiSecondary || unit.unitId
}

function formatTransferError(error: unknown, action: 'dispatch' | 'receive') {
  if (error instanceof ApiError) {
    if (error.status === 403) {
      return `Site permission denied: ${error.message}`
    }
    if (error.status === 409) {
      return action === 'receive'
        ? `Transfer conflict: ${error.message}`
        : `Dispatch conflict (concurrent lock, unit status, or insufficient stock): ${error.message}`
    }
    if (error.status === 422) {
      return `Manager note required for a shortfall: ${error.message}`
    }
  }
  return error instanceof Error ? error.message : 'The transfer request failed.'
}

export default function TransfersPage() {
  const { user } = useAuth()
  const { notify } = useRealtime()
  const [mode, setMode] = useState<TransferMode>('dispatch')
  const [sites, setSites] = useState<SiteOption[]>([])
  const [products, setProducts] = useState<ProductOption[]>([])
  const [availableUnits, setAvailableUnits] = useState<AvailableUnit[]>([])
  const [isLoadingOptions, setIsLoadingOptions] = useState(true)
  const [optionsError, setOptionsError] = useState('')

  const [transferNo, setTransferNo] = useState('')
  const [fromSiteId, setFromSiteId] = useState('')
  const [toSiteId, setToSiteId] = useState('')
  const [vehicleRef, setVehicleRef] = useState('')
  const [dispatchLines, setDispatchLines] = useState<DispatchLine[]>([
    { ...EMPTY_LINE },
  ])
  const [dispatchError, setDispatchError] = useState('')
  const [dispatchNotice, setDispatchNotice] = useState('')
  const [isDispatching, setIsDispatching] = useState(false)
  const [printNote, setPrintNote] = useState<PrintNote | null>(null)

  const [receiveTransferId, setReceiveTransferId] = useState('')
  const [receiveData, setReceiveData] = useState<TransferDetails | null>(null)
  const [managerNote, setManagerNote] = useState('')
  const [receiveLines, setReceiveLines] = useState<
    Array<{ receivedQty: string; discrepancyNote: string }>
  >([])
  const [receiveError, setReceiveError] = useState('')
  const [receiveNotice, setReceiveNotice] = useState('')
  const [isLoadingTransfer, setIsLoadingTransfer] = useState(false)
  const [isReceiving, setIsReceiving] = useState(false)

  useEffect(() => {
    let active = true
    Promise.all([
      apiRequest<{ items: SiteOption[] }>('/transfers/sites'),
      apiRequest<{ items: ProductOption[] }>('/products'),
    ])
      .then(([siteResponse, productResponse]) => {
        if (!active) return
        setSites(siteResponse.items)
        setProducts(productResponse.items)
        setOptionsError('')
      })
      .catch((error: unknown) => {
        if (active) {
          setOptionsError(
            error instanceof Error
              ? error.message
              : 'Unable to load sites and products.',
          )
        }
      })
      .finally(() => {
        if (active) setIsLoadingOptions(false)
      })

    return () => {
      active = false
    }
  }, [])

  const fromSite = sites.find((site) => site.id === fromSiteId)
  const toSite = sites.find((site) => site.id === toSiteId)
  const dispatchableSites = sites.filter(
    (site) =>
      user?.role === 'ADMINISTRATOR' ||
      user?.assignedSiteIds.includes(site.id) === true,
  )

  const dispatchItems = useMemo(
    () =>
      dispatchLines
        .map((line) => ({
          line,
          product: products.find((product) => product.id === line.productId),
        }))
        .filter(
          (entry): entry is { line: DispatchLine; product: ProductOption } =>
            Boolean(entry.product),
        ),
    [dispatchLines, products],
  )

  const hasShortfall =
    receiveData?.items.some((item, index) => {
      const receivedQty = Number(receiveLines[index]?.receivedQty)
      return Number.isInteger(receivedQty) && receivedQty < item.dispatchedQty
    }) ?? false

  async function handleFromSiteChange(siteId: string) {
    setFromSiteId(siteId)
    setAvailableUnits([])
    if (!siteId) return
    try {
      const response = await apiRequest<{ items: AvailableUnit[] }>(
        `/transfers/available-units?siteId=${encodeURIComponent(siteId)}`,
      )
      setAvailableUnits(response.items)
    } catch (error) {
      setDispatchError(formatTransferError(error, 'dispatch'))
    }
  }

  useRealtimeEvent('transfer:updated', (payload) => {
    if (fromSiteId) {
      void apiRequest<{ items: AvailableUnit[] }>(
        `/transfers/available-units?siteId=${encodeURIComponent(fromSiteId)}`,
      )
        .then((response) => setAvailableUnits(response.items))
        .catch(() => {})
    }
    if (receiveData && receiveData.transfer.id === payload.transferId) {
      void apiRequest<TransferDetails>(
        `/transfers/${encodeURIComponent(payload.transferId)}`,
      )
        .then((details) => setReceiveData(details))
        .catch(() => {})
    }
    notify(
      'Transfer updated',
      payload.transferNo ? `${payload.transferNo} (${payload.status})` : payload.status,
    )
  })

  useRealtimeEvent('stock:updated', (payload) => {
    if (fromSiteId) {
      void apiRequest<{ items: AvailableUnit[] }>(
        `/transfers/available-units?siteId=${encodeURIComponent(fromSiteId)}`,
      )
        .then((response) => setAvailableUnits(response.items))
        .catch(() => {})
    }
    notify(
      'Stock updated',
      payload.referenceNo
        ? `${payload.source.replace(/_/g, ' ')} · ${payload.referenceNo}`
        : payload.source.replace(/_/g, ' '),
    )
  })

  useRealtimeEvent('unit:status_changed', (payload) => {
    if (fromSiteId) {
      void apiRequest<{ items: AvailableUnit[] }>(
        `/transfers/available-units?siteId=${encodeURIComponent(fromSiteId)}`,
      )
        .then((response) => setAvailableUnits(response.items))
        .catch(() => {})
    }
    notify('Unit status changed', `Status: ${payload.status}`)
  })

  useRealtimeEvent('count:escalated', (payload) => {
    notify(
      payload.status === 'APPROVED' ? 'Escalated count approved' : 'Count escalated',
      payload.scopeLabel ? `${payload.scopeLabel} (${payload.status})` : payload.status,
    )
  })

  function updateDispatchLine(index: number, patch: Partial<DispatchLine>) {
    setDispatchLines((current) =>
      current.map((line, lineIndex) =>
        lineIndex === index
          ? {
              ...line,
              ...patch,
              ...(patch.productId !== undefined ? { unitId: '' } : {}),
            }
          : line,
      ),
    )
  }

  function addDispatchLine() {
    setDispatchLines((current) => [...current, { ...EMPTY_LINE }])
  }

  function removeDispatchLine(index: number) {
    setDispatchLines((current) =>
      current.length === 1
        ? [{ ...EMPTY_LINE }]
        : current.filter((_, lineIndex) => lineIndex !== index),
    )
  }

  async function handleDispatch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setDispatchError('')
    setDispatchNotice('')
    if (!fromSite || !toSite || fromSite.id === toSite.id) return

    const items = dispatchItems.map(({ line, product }) => ({
      productId: product.id,
      ...(product.is_serialized ? { unitId: line.unitId } : {}),
      quantity: product.is_serialized ? 1 : Number(line.quantity),
    }))
    if (
      items.length === 0 ||
      items.some(
        (item) =>
          !item.productId ||
          ('unitId' in item && !item.unitId) ||
          !Number.isInteger(item.quantity) ||
          item.quantity < 1,
      )
    ) {
      setDispatchError('Complete each product, unit, and quantity before dispatch.')
      return
    }

    setIsDispatching(true)
    try {
      const response = await apiRequest<{
        transfer: { id: string; transfer_no: string; status: string }
      }>('/transfers', {
        method: 'POST',
        body: JSON.stringify({
          transferNo: transferNo.trim(),
          fromSiteId,
          toSiteId,
          ...(vehicleRef.trim() ? { vehicleRef: vehicleRef.trim() } : {}),
          items,
        }),
      })
      const note: PrintNote = {
        transferNo: response.transfer.transfer_no || transferNo.trim(),
        fromSite: `${fromSite.code} — ${fromSite.name}`,
        toSite: `${toSite.code} — ${toSite.name}`,
        vehicleRef: vehicleRef.trim() || '—',
        items: dispatchItems.map(({ line, product }) => {
          if (product.is_serialized) {
            const unit = availableUnits.find(
              (availableUnit) => availableUnit.unitId === line.unitId,
            )
            return {
              label: `${product.sku} · ${product.brand} ${product.model_name}`,
              quantity: 1,
              identifiers: unit ? getIdentifier(unit) : line.unitId,
            }
          }
          return {
            label: `${product.sku} · ${product.brand} ${product.model_name}`,
            quantity: Number(line.quantity),
            identifiers: '—',
          }
        }),
      }
      setPrintNote(note)
      setDispatchNotice(
        `Transfer ${note.transferNo} dispatched successfully (${response.transfer.status}).`,
      )
      setTransferNo('')
      setVehicleRef('')
      setDispatchLines([{ ...EMPTY_LINE }])
      setAvailableUnits((current) =>
        current.filter(
          (unit) => !items.some((item) => 'unitId' in item && item.unitId === unit.unitId),
        ),
      )
    } catch (error) {
      setDispatchError(formatTransferError(error, 'dispatch'))
    } finally {
      setIsDispatching(false)
    }
  }

  async function loadTransfer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setReceiveError('')
    setReceiveNotice('')
    setReceiveData(null)
    setIsLoadingTransfer(true)
    try {
      const details = await apiRequest<TransferDetails>(
        `/transfers/${encodeURIComponent(receiveTransferId.trim())}`,
      )
      setReceiveData(details)
      setManagerNote(details.transfer.managerNote ?? '')
      setReceiveLines(
        details.items.map((item) => ({
          receivedQty: String(item.dispatchedQty),
          discrepancyNote: item.discrepancyNote ?? '',
        })),
      )
    } catch (error) {
      setReceiveError(formatTransferError(error, 'receive'))
    } finally {
      setIsLoadingTransfer(false)
    }
  }

  function updateReceiveLine(
    index: number,
    patch: Partial<{ receivedQty: string; discrepancyNote: string }>,
  ) {
    setReceiveLines((current) =>
      current.map((line, lineIndex) =>
        lineIndex === index ? { ...line, ...patch } : line,
      ),
    )
  }

  async function handleReceive(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setReceiveError('')
    setReceiveNotice('')
    if (!receiveData) return
    if (hasShortfall && !managerNote.trim()) {
      setReceiveError('A manager note is required when any line has a shortfall.')
      return
    }

    setIsReceiving(true)
    try {
      const result = await apiRequest<{
        transferId: string
        status: 'RECEIVED' | 'PARTIAL_DISCREPANCY'
      }>(`/transfers/${encodeURIComponent(receiveData.transfer.id)}/receive`, {
        method: 'POST',
        body: JSON.stringify({
          ...(managerNote.trim() ? { managerNote: managerNote.trim() } : {}),
          items: receiveData.items.map((item, index) => ({
            transferItemId: item.transferItemId,
            receivedQty: Number(receiveLines[index]?.receivedQty),
            ...(receiveLines[index]?.discrepancyNote.trim()
              ? { discrepancyNote: receiveLines[index].discrepancyNote.trim() }
              : {}),
          })),
        }),
      })
      setReceiveNotice(
        `Transfer ${receiveData.transfer.transferNo} received successfully (${result.status}).`,
      )
      setReceiveData((current) =>
        current
          ? {
              ...current,
              transfer: { ...current.transfer, status: result.status },
            }
          : current,
      )
    } catch (error) {
      setReceiveError(formatTransferError(error, 'receive'))
    } finally {
      setIsReceiving(false)
    }
  }

  function printStockTransferNote() {
    if (!printNote) return
    window.print()
  }

  return (
    <section className="transfers-page">
      <header className="transfers-heading">
        <div>
          <p className="eyebrow">Stock movement</p>
          <h1>Transfers Dispatch &amp; Receive</h1>
          <p className="transfers-subtitle">
            {user?.companyCode} · Dispatch stock and reconcile incoming transfers
          </p>
        </div>
      </header>

      <div className="transfer-mode-tabs" role="tablist" aria-label="Transfer mode">
        <button
          aria-selected={mode === 'dispatch'}
          className={mode === 'dispatch' ? 'transfer-tab active' : 'transfer-tab'}
          onClick={() => setMode('dispatch')}
          role="tab"
          type="button"
        >
          Dispatch transfer
        </button>
        <button
          aria-selected={mode === 'receive'}
          className={mode === 'receive' ? 'transfer-tab active' : 'transfer-tab'}
          onClick={() => setMode('receive')}
          role="tab"
          type="button"
        >
          Receive incoming transfer
        </button>
      </div>

      {optionsError && mode === 'dispatch' && (
        <div className="transfer-banner error" role="alert">
          Could not load sites and products: {optionsError}
        </div>
      )}
      {dispatchError && mode === 'dispatch' && (
        <div className="transfer-banner error" role="alert">
          {dispatchError}
        </div>
      )}
      {dispatchNotice && mode === 'dispatch' && (
        <div className="transfer-banner success" role="status">
          {dispatchNotice}
        </div>
      )}
      {receiveError && mode === 'receive' && (
        <div className="transfer-banner error" role="alert">
          {receiveError}
        </div>
      )}
      {receiveNotice && mode === 'receive' && (
        <div className="transfer-banner success" role="status">
          {receiveNotice}
        </div>
      )}

      {mode === 'dispatch' ? (
        <form className="transfer-panel" onSubmit={handleDispatch}>
          <div className="transfer-section-heading">
            <div>
              <p className="step-label">Dispatch</p>
              <h2>Transfer details</h2>
            </div>
            {printNote && (
              <button
                className="print-note-button"
                onClick={printStockTransferNote}
                type="button"
              >
                Print A4 transfer note
              </button>
            )}
          </div>

          <div className="transfer-form-grid">
            <label className="transfer-field">
              <span>Transfer number</span>
              <input
                autoComplete="off"
                onChange={(event) => setTransferNo(event.target.value)}
                placeholder="e.g. TR-2026-001"
                required
                value={transferNo}
              />
            </label>
            <label className="transfer-field">
              <span>Origin site</span>
              <select
                disabled={isLoadingOptions}
                onChange={(event) => void handleFromSiteChange(event.target.value)}
                required
                value={fromSiteId}
              >
                <option value="">
                  {isLoadingOptions ? 'Loading sites…' : 'Select origin'}
                </option>
                {dispatchableSites.map((site) => (
                  <option key={site.id} value={site.id}>
                    {site.code} — {site.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="transfer-field">
              <span>Destination site</span>
              <select
                disabled={!fromSiteId || isLoadingOptions}
                onChange={(event) => setToSiteId(event.target.value)}
                required
                value={toSiteId}
              >
                <option value="">Select destination</option>
                {sites
                  .filter((site) => site.id !== fromSiteId)
                  .map((site) => (
                    <option key={site.id} value={site.id}>
                      {site.code} — {site.name}
                    </option>
                  ))}
              </select>
            </label>
            <label className="transfer-field">
              <span>Vehicle reference <em>optional</em></span>
              <input
                autoComplete="off"
                onChange={(event) => setVehicleRef(event.target.value)}
                placeholder="Vehicle / docket number"
                value={vehicleRef}
              />
            </label>
          </div>
          {fromSiteId && fromSiteId === toSiteId && (
            <p className="transfer-inline-error" role="alert">
              Origin and destination must be different sites.
            </p>
          )}

          <div className="transfer-section-heading item-heading">
            <div>
              <p className="step-label">Items</p>
              <h2>Items to dispatch</h2>
            </div>
            <button
              className="add-line-button"
              disabled={isLoadingOptions}
              onClick={addDispatchLine}
              type="button"
            >
              + Add item
            </button>
          </div>
          <div className="dispatch-lines">
            {dispatchLines.map((line, index) => {
              const product = products.find((item) => item.id === line.productId)
              const productUnits = availableUnits.filter(
                (unit) =>
                  unit.productId === line.productId &&
                  !dispatchLines.some(
                    (otherLine, otherIndex) =>
                      otherIndex !== index && otherLine.unitId === unit.unitId,
                  ),
              )
              return (
                <div className="dispatch-line" key={`dispatch-${index}`}>
                  <label className="transfer-field product-field">
                    <span>Product</span>
                    <select
                      onChange={(event) =>
                        updateDispatchLine(index, { productId: event.target.value })
                      }
                      required
                      value={line.productId}
                    >
                      <option value="">Select product</option>
                      {products.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.sku} · {item.brand} {item.model_name}
                        </option>
                      ))}
                    </select>
                  </label>
                  {product?.is_serialized ? (
                    <label className="transfer-field unit-field">
                      <span>Unit / serial</span>
                      <select
                        disabled={!fromSiteId}
                        onChange={(event) =>
                          updateDispatchLine(index, { unitId: event.target.value })
                        }
                        required
                        value={line.unitId}
                      >
                        <option value="">
                          {!fromSiteId
                            ? 'Select origin first'
                            : productUnits.length
                              ? 'Select a unit'
                              : 'No transferable units'}
                        </option>
                        {productUnits.map((unit) => (
                          <option key={unit.unitId} value={unit.unitId}>
                            {getIdentifier(unit)}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : (
                    <label className="transfer-field qty-field">
                      <span>Quantity</span>
                      <input
                        min={1}
                        onChange={(event) =>
                          updateDispatchLine(index, { quantity: event.target.value })
                        }
                        required
                        type="number"
                        value={line.quantity}
                      />
                    </label>
                  )}
                  <span className="line-type">
                    {product
                      ? product.is_serialized
                        ? 'Serialized · 1 unit'
                        : 'Quantity-tracked'
                      : '—'}
                  </span>
                  <button
                    aria-label={`Remove dispatch item ${index + 1}`}
                    className="remove-line"
                    onClick={() => removeDispatchLine(index)}
                    type="button"
                  >
                    Remove
                  </button>
                </div>
              )
            })}
          </div>
          <footer className="transfer-actions">
            <p>Serialized units must be transferable and assigned to the origin site.</p>
            <button
              className="transfer-submit"
              disabled={
                isDispatching ||
                isLoadingOptions ||
                !fromSiteId ||
                !toSiteId ||
                fromSiteId === toSiteId
              }
              type="submit"
            >
              {isDispatching ? 'Dispatching…' : 'Dispatch transfer'}
            </button>
          </footer>
        </form>
      ) : (
        <div className="transfer-panel receive-panel">
          <div className="transfer-section-heading">
            <div>
              <p className="step-label">Receive</p>
              <h2>Incoming transfer</h2>
            </div>
          </div>
          <form className="load-transfer-form" onSubmit={loadTransfer}>
            <label className="transfer-field">
              <span>Transfer ID</span>
              <input
                autoComplete="off"
                onChange={(event) => {
                  setReceiveTransferId(event.target.value)
                  setReceiveData(null)
                }}
                placeholder="Paste or scan transfer ID"
                required
                value={receiveTransferId}
              />
            </label>
            <button
              className="add-line-button"
              disabled={isLoadingTransfer}
              type="submit"
            >
              {isLoadingTransfer ? 'Loading…' : 'Load transfer'}
            </button>
          </form>

          {receiveData && (
            <form className="receive-form" onSubmit={handleReceive}>
              <div className="incoming-summary">
                <div>
                  <span>Transfer</span>
                  <strong>{receiveData.transfer.transferNo}</strong>
                </div>
                <div>
                  <span>From</span>
                  <strong>
                    {receiveData.transfer.fromSiteCode} — {receiveData.transfer.fromSiteName}
                  </strong>
                </div>
                <div>
                  <span>To</span>
                  <strong>
                    {receiveData.transfer.toSiteCode} — {receiveData.transfer.toSiteName}
                  </strong>
                </div>
                <span className={`transfer-status ${receiveData.transfer.status.toLowerCase()}`}>
                  {receiveData.transfer.status.replace('_', ' ')}
                </span>
              </div>
              {receiveData.transfer.status !== 'IN_TRANSIT' && (
                <div className="transfer-banner error" role="alert">
                  This transfer is already closed. It cannot be received a second time.
                </div>
              )}
              <div className="receive-table-wrap">
                <table className="receive-table">
                  <thead>
                    <tr>
                      <th scope="col">Item / serial</th>
                      <th scope="col">Dispatched</th>
                      <th scope="col">Received</th>
                      <th scope="col">Discrepancy note</th>
                    </tr>
                  </thead>
                  <tbody>
                    {receiveData.items.map((item, index) => {
                      const receivedQty = Number(receiveLines[index]?.receivedQty)
                      const shortfall =
                        Number.isInteger(receivedQty) && receivedQty < item.dispatchedQty
                      return (
                        <tr className={shortfall ? 'shortfall-row' : ''} key={item.transferItemId}>
                          <td>
                            <strong>
                              {item.sku} · {item.brand} {item.modelName}
                            </strong>
                            <span>
                              {item.imeiPrimary ||
                                item.serialNumber ||
                                (item.isSerialized ? 'Serialized unit' : 'Quantity item')}
                            </span>
                          </td>
                          <td>{item.dispatchedQty}</td>
                          <td>
                            <input
                              aria-label={`Received quantity for ${item.sku}`}
                              max={item.dispatchedQty}
                              min={0}
                              onChange={(event) =>
                                updateReceiveLine(index, {
                                  receivedQty: event.target.value,
                                })
                              }
                              required
                              type="number"
                              value={receiveLines[index]?.receivedQty ?? ''}
                            />
                          </td>
                          <td>
                            <input
                              aria-label={`Discrepancy note for ${item.sku}`}
                              onChange={(event) =>
                                updateReceiveLine(index, {
                                  discrepancyNote: event.target.value,
                                })
                              }
                              placeholder={shortfall ? 'Describe shortfall' : 'Optional'}
                              value={receiveLines[index]?.discrepancyNote ?? ''}
                            />
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
              {hasShortfall && (
                <div className="shortfall-notice" role="status">
                  One or more received quantities are below dispatched quantities.
                  Add a manager note to record this discrepancy.
                </div>
              )}
              <div className="receive-footer">
                <label className="transfer-field manager-note">
                  <span>
                    Manager note {hasShortfall && <em className="required-note">required for shortfall</em>}
                  </span>
                  <textarea
                    onChange={(event) => setManagerNote(event.target.value)}
                    placeholder="Explain any shortfall or receiving exception"
                    rows={2}
                    value={managerNote}
                  />
                </label>
                <button
                  className="transfer-submit"
                  disabled={
                    isReceiving ||
                    receiveData.transfer.status !== 'IN_TRANSIT' ||
                    receiveData.items.length !== receiveLines.length
                  }
                  type="submit"
                >
                  {isReceiving ? 'Recording receipt…' : 'Confirm receipt'}
                </button>
              </div>
            </form>
          )}
        </div>
      )}

      {printNote && (
        <article className="print-transfer-note" aria-hidden="true">
          <header>
            <strong>StockRoom</strong>
            <span>ZENMARK DIGITAL</span>
          </header>
          <h1>STOCK TRANSFER NOTE</h1>
          <div className="print-note-meta">
            <p><strong>Transfer number:</strong> {printNote.transferNo}</p>
            <p><strong>Vehicle reference:</strong> {printNote.vehicleRef}</p>
            <p><strong>Origin:</strong> {printNote.fromSite}</p>
            <p><strong>Destination:</strong> {printNote.toSite}</p>
            <p><strong>Dispatched on:</strong> {new Date().toLocaleString()}</p>
          </div>
          <table>
            <thead>
              <tr>
                <th>#</th>
                <th>Item / SKU</th>
                <th>Qty</th>
                <th>Serial / IMEI</th>
              </tr>
            </thead>
            <tbody>
              {printNote.items.map((item, index) => (
                <tr key={`${item.label}-${index}`}>
                  <td>{index + 1}</td>
                  <td>{item.label}</td>
                  <td>{item.quantity}</td>
                  <td>{item.identifiers}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <footer>
            <div>Dispatched by: __________________________</div>
            <div>Received by: __________________________</div>
            <div>Signature / date: ______________________</div>
          </footer>
        </article>
      )}
    </section>
  )
}
