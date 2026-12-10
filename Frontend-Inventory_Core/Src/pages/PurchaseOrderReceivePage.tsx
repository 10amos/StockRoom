import { useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { Link, useParams } from 'react-router-dom'
import { ApiError, apiRequest } from '../api/client'
import PurchaseOrderReceiptLine from '../components/PurchaseOrderReceiptLine'
import { validateReceiptLines } from './purchaseOrderReceive'
import type { PurchaseOrder, ReceiptLineDraft } from './purchaseOrderReceive'
import './PurchaseOrderReceivePage.css'

interface Location {
  id: string
  code: string
  name: string
  isDefault: boolean
}

interface ReceiptResult {
  receiptId: string
  status: 'PARTIALLY_RECEIVED' | 'RECEIVED'
  locationId: string
  lines: Array<{ poLineId: string; receivedQuantity: number; totalReceivedQuantity: number }>
  units: Array<{
    id: string
    productId: string
    imeiPrimary: string | null
    imeiSecondary: string | null
    serialNumber: string | null
    needsCorrection: boolean
  }>
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : 'The request failed.'
}

function statusLabel(status: PurchaseOrder['status']): string {
  return (status === 'PARTIAL' ? 'PARTIALLY_RECEIVED' : status).replace(/_/g, ' ')
}

function ReceiveOrder({ id }: { id: string }) {
  const [order, setOrder] = useState<PurchaseOrder | null>(null)
  const [locations, setLocations] = useState<Location[]>([])
  const [locationId, setLocationId] = useState('')
  const [drafts, setDrafts] = useState<Record<string, ReceiptLineDraft>>({})
  const [receipt, setReceipt] = useState<ReceiptResult | null>(null)
  const [loadError, setLoadError] = useState('')
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [locationError, setLocationError] = useState('')
  const [locationAttempt, setLocationAttempt] = useState(0)
  const [locationsLoaded, setLocationsLoaded] = useState(false)
  const [submitError, setSubmitError] = useState('')
  const [needsRefresh, setNeedsRefresh] = useState(false)
  const [isLoading, setIsLoading] = useState(true)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const submitting = useRef(false)

  useEffect(() => {
    let active = true
    apiRequest<{ purchaseOrder: PurchaseOrder }>(`/purchase-orders/${encodeURIComponent(id)}`)
      .then(({ purchaseOrder }) => {
        if (active) setOrder(purchaseOrder)
      })
      .catch((error: unknown) => { if (active) setLoadError(message(error)) })
      .finally(() => { if (active) setIsLoading(false) })
    return () => { active = false }
  }, [id, loadAttempt])

  useEffect(() => {
    if (!order?.siteId) return
    let active = true
    apiRequest<{ items: Location[] }>(`/sites/${encodeURIComponent(order.siteId)}/locations`)
      .then(({ items }) => {
        if (!active) return
        setLocations(items)
        setLocationsLoaded(true)
        setLocationId((current) => items.some((location) => location.id === current)
          ? current : items.find((location) => location.isDefault)?.id ?? '')
        setLocationError('')
      })
      .catch((error: unknown) => { if (active) setLocationError(message(error)) })
    return () => { active = false }
  }, [order?.siteId, locationAttempt])

  const validation = useMemo(() => validateReceiptLines(order?.lines ?? [], drafts), [order, drafts])
  const closed = order?.status === 'RECEIVED' || order?.status === 'CLOSED'
  const canSubmit = Boolean(order && !closed && !needsRefresh && locationId && !isSubmitting &&
    validation.lines.length && Object.keys(validation.errors).length === 0)

  async function refreshOrder() {
    try {
      const { purchaseOrder } = await apiRequest<{ purchaseOrder: PurchaseOrder }>(
        `/purchase-orders/${encodeURIComponent(id)}`,
      )
      setOrder(purchaseOrder)
      setNeedsRefresh(false)
      setLoadError('')
    } catch (error) {
      setNeedsRefresh(true)
      setLoadError(`The order could not be refreshed: ${message(error)}`)
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!canSubmit || submitting.current) return
    submitting.current = true
    setIsSubmitting(true)
    setSubmitError('')
    try {
      const result = await apiRequest<ReceiptResult>(`/purchase-orders/${encodeURIComponent(id)}/receive`, {
        method: 'POST',
        body: JSON.stringify({ locationId, lines: validation.lines }),
      })
      setReceipt(result)
      setDrafts({})
      setNeedsRefresh(true)
      await refreshOrder()
    } catch (error) {
      if (error instanceof ApiError && error.status < 500) {
        setSubmitError(message(error))
      } else {
        setNeedsRefresh(true)
        setSubmitError(`Receipt outcome is unknown: ${message(error)}. Refresh and verify the order before retrying.`)
      }
    } finally {
      submitting.current = false
      setIsSubmitting(false)
    }
  }

  return (
    <section className="por-page">
      <header className="por-header">
        <div>
          <Link to="/receipts">← Back to receipts</Link>
          <h1>Receive purchase order</h1>
          <p>Receive a partial delivery and record its stock movements.</p>
        </div>
        {order && <span className="por-badge">{statusLabel(order.status)}</span>}
      </header>

      {isLoading && <p role="status">Loading purchase order…</p>}
      {loadError && (
        <div className="por-alert por-alert--error" role="alert">
          {loadError}
          {needsRefresh && <button type="button" onClick={() => void refreshOrder()}>Retry refresh</button>}
          {!needsRefresh && <button type="button" onClick={() => {
            setIsLoading(true)
            setLoadError('')
            setLoadAttempt((current) => current + 1)
          }}>Retry</button>}
        </div>
      )}
      {submitError && <div className="por-alert por-alert--error" role="alert">{submitError}</div>}
      {needsRefresh && !loadError && (
        <button type="button" onClick={() => void refreshOrder()}>Refresh order</button>
      )}
      {receipt && (
        <section className="por-alert por-alert--success" role="status" aria-label="Receipt confirmation">
          <strong>Receipt saved · {receipt.lines.reduce((sum, line) => sum + line.receivedQuantity, 0)} units received.</strong>
          <p>Stock movement ledger updated. Receipt: {receipt.receiptId}</p>
          <ul>
            {receipt.lines.map((line) => {
              const product = order?.lines.find((item) => item.id === line.poLineId)
              return <li key={line.poLineId}>{product ? `${product.brand} ${product.modelName}` : line.poLineId}: +{line.receivedQuantity}</li>
            })}
          </ul>
          {receipt.units.length > 0 && (
            <ul>
              {receipt.units.map((unit) => (
                <li key={unit.id}>
                  {unit.imeiPrimary || unit.serialNumber || unit.imeiSecondary || unit.id}
                  {unit.needsCorrection && ' — identifier requires correction'}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {order && (
        <form onSubmit={handleSubmit} noValidate>
          <div className="por-summary">
            <div><span>PO number</span><strong>{order.poNumber}</strong></div>
            <div><span>Supplier</span><strong>{order.supplierName}</strong></div>
            <div><span>Site</span><strong>{order.siteName} [{order.siteCode}]</strong></div>
            <label>
              <span>Receiving location</span>
              <select value={locationId} disabled={isSubmitting || closed || needsRefresh}
                onChange={(event) => setLocationId(event.target.value)} required>
                <option value="">Select a location</option>
                {locations.map((location) => <option key={location.id} value={location.id}>
                  {location.code} · {location.name}{location.isDefault ? ' (default)' : ''}
                </option>)}
              </select>
            </label>
          </div>
          {locationError && <div className="por-alert por-alert--error" role="alert">
            Could not load locations: {locationError}
            <button type="button" onClick={() => setLocationAttempt((current) => current + 1)}>Retry</button>
          </div>}
          {!locationError && locationsLoaded && locations.length === 0 && <p className="por-muted">No active receiving locations available.</p>}
          {closed && <p className="por-muted">This purchase order is {order.status === 'CLOSED' ? 'closed' : 'fully received'}.</p>}
          <div className="por-table-wrap">
            <table>
              <thead><tr><th>Item</th><th>Ordered</th><th>Received</th><th>Remaining</th><th>Receive this delivery</th></tr></thead>
              <tbody>
                {order.lines.map((line) => <PurchaseOrderReceiptLine
                  key={line.id} line={line} draft={drafts[line.id]} errors={validation.errors[line.id] ?? []}
                  disabled={Boolean(closed || needsRefresh || isSubmitting)}
                  onChange={(draft) => setDrafts((current) => ({ ...current, [line.id]: draft }))}
                />)}
              </tbody>
            </table>
          </div>
          {order.lines.length === 0 && <p className="por-muted">This purchase order has no lines.</p>}
          <button className="por-submit" type="submit" disabled={!canSubmit}>
            {isSubmitting ? 'Receiving…' : 'Receive delivery'}
          </button>
        </form>
      )}
    </section>
  )
}

export default function PurchaseOrderReceivePage() {
  const { id } = useParams<{ id: string }>()
  if (!id) return <p role="alert">Purchase order ID is required.</p>
  return <ReceiveOrder key={id} id={id} />
}
