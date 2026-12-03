import { useEffect, useState } from 'react'
import { apiRequest } from '../api/client'
import './MovementHistoryTable.css'

interface Movement {
  id: string
  siteId: string
  locationId: string | null
  itemVariantId: string
  movementType: string
  stockStatus: string
  deltaQty: number
  referenceType: string | null
  referenceId: string | null
  createdAt: string
  siteCode: string
  siteName: string
  locationCode: string | null
  locationName: string | null
  itemCode: string
  sku: string
  variantName: string
  brand: string | null
  modelName: string | null
  actorName: string
  actorEmail: string
}

interface MovementResponse {
  items: Movement[]
  total: number
  limit: number
  offset: number
}

interface MovementHistoryTableProps {
  siteId?: string
  productId?: string
  compact?: boolean
  pageSize?: number
}

function formatTimestamp(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

export default function MovementHistoryTable({
  siteId,
  productId,
  compact = false,
  pageSize = 25,
}: MovementHistoryTableProps) {
  const [offset, setOffset] = useState(0)
  const [responseState, setResponseState] = useState<{
    key: string
    items: Movement[]
    total: number
    error: string
  }>({ key: '', items: [], total: 0, error: '' })
  const requestKey = JSON.stringify([
    siteId,
    productId,
    compact,
    pageSize,
    offset,
  ])
  const isLoading = responseState.key !== requestKey
  const items = isLoading ? [] : responseState.items
  const total = isLoading ? 0 : responseState.total
  const error = isLoading ? '' : responseState.error

  useEffect(() => {
    let active = true
    const query = new URLSearchParams({
      limit: String(compact ? Math.min(pageSize, 10) : pageSize),
      offset: String(compact ? 0 : offset),
    })
    if (siteId) query.set('siteId', siteId)
    if (productId) query.set('productId', productId)

    apiRequest<MovementResponse>(`/ledger/movements?${query.toString()}`)
      .then((response) => {
        if (!active) return
        setResponseState({
          key: requestKey,
          items: response.items ?? [],
          total: response.total ?? 0,
          error: '',
        })
      })
      .catch((requestError: unknown) => {
        if (!active) return
        setResponseState({
          key: requestKey,
          items: [],
          total: 0,
          error: requestError instanceof Error
            ? requestError.message
            : 'Unable to load movement history.',
        })
      })

    return () => {
      active = false
    }
  }, [compact, offset, pageSize, productId, requestKey, siteId])

  const displayedPageSize = compact ? Math.min(pageSize, 10) : pageSize
  const firstResult = total === 0 ? 0 : offset + 1
  const lastResult = Math.min(offset + items.length, total)

  return (
    <section className={`movement-history-card${compact ? ' movement-history-card--compact' : ''}`}>
      {!compact && (
        <header className="movement-history-header">
          <div>
            <p className="eyebrow">Immutable stock ledger</p>
            <h2>Movement history</h2>
          </div>
          <span>{total.toLocaleString()} transactions</span>
        </header>
      )}
      {isLoading && <p className="movement-history-state">Loading movements…</p>}
      {error && <p className="movement-history-error" role="alert">{error}</p>}
      {!isLoading && !error && items.length === 0 && (
        <p className="movement-history-state">No stock movements found for this selection.</p>
      )}
      {!isLoading && !error && items.length > 0 && (
        <div className="movement-history-scroll">
          <table className="movement-history-table">
            <thead>
              <tr>
                <th>Reference</th>
                <th>Product / SKU</th>
                <th>Movement</th>
                <th>Qty</th>
                <th>Site / Location</th>
                <th>Responsible</th>
                <th>Timestamp</th>
              </tr>
            </thead>
            <tbody>
              {items.map((movement) => (
                <tr key={movement.id}>
                  <td>{movement.referenceId || movement.referenceType || '—'}</td>
                  <td>
                    <strong>{movement.brand} {movement.modelName}</strong>
                    <small>{movement.itemCode} · {movement.sku}</small>
                  </td>
                  <td>{movement.movementType} · {movement.stockStatus}</td>
                  <td className={movement.deltaQty > 0 ? 'movement-quantity-in' : 'movement-quantity-out'}>
                    {movement.deltaQty > 0 ? '+' : ''}{movement.deltaQty}
                  </td>
                  <td>
                    <strong>{movement.siteCode} · {movement.siteName}</strong>
                    <small>
                      {movement.locationCode
                        ? `${movement.locationCode} · ${movement.locationName}`
                        : 'Unassigned location'}
                    </small>
                  </td>
                  <td>{movement.actorName || movement.actorEmail}</td>
                  <td>{formatTimestamp(movement.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {!compact && !isLoading && !error && total > displayedPageSize && (
        <footer className="movement-history-pagination">
          <span>Showing {firstResult}–{lastResult} of {total}</span>
          <div>
            <button
              disabled={offset === 0}
              onClick={() => setOffset(Math.max(0, offset - displayedPageSize))}
              type="button"
            >
              Previous
            </button>
            <button
              disabled={offset + displayedPageSize >= total}
              onClick={() => setOffset(offset + displayedPageSize)}
              type="button"
            >
              Next
            </button>
          </div>
        </footer>
      )}
    </section>
  )
}
