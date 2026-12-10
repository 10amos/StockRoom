import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { apiRequest } from '../api/client'
import TransferActionPanel from '../components/TransferActionPanel'
import { useRealtimeEvent } from '../realtime/SocketProvider'
import type { TransferDetail, TransferFilters, TransferListItem, TransferStatus } from './transferBoard'
import {
  EMPTY_FILTERS,
  filterTransfers,
  nextAction,
  STATUS_LABEL,
  summariseTransit,
} from './transferBoard'
import './TransferBoardPage.css'

interface ListResult {
  refreshKey: number
  items: TransferListItem[]
  error: string
}

interface DetailResult {
  id: string
  refreshKey: number
  detail: TransferDetail | null
  error: string
}

const STATUSES: TransferStatus[] = ['draft', 'dispatched', 'received']

export default function TransferBoardPage() {
  const [refreshKey, setRefreshKey] = useState(0)
  const [listResult, setListResult] = useState<ListResult | null>(null)
  const [filters, setFilters] = useState<TransferFilters>(EMPTY_FILTERS)
  const [selectedId, setSelectedId] = useState('')
  const [detailResult, setDetailResult] = useState<DetailResult | null>(null)
  const [feedback, setFeedback] = useState<{ tone: 'success' | 'error'; message: string } | null>(null)

  useEffect(() => {
    let active = true
    apiRequest<{ items: TransferListItem[] }>('/transfers')
      .then(({ items }) => {
        if (active) setListResult({ refreshKey, items, error: '' })
      })
      .catch((caught: unknown) => {
        if (active) {
          setListResult({
            refreshKey,
            items: [],
            error: caught instanceof Error ? caught.message : 'Unable to load transfers.',
          })
        }
      })
    return () => {
      active = false
    }
  }, [refreshKey])

  useEffect(() => {
    if (!selectedId) return
    let active = true
    apiRequest<TransferDetail>(`/transfers/${encodeURIComponent(selectedId)}`)
      .then((detail) => {
        if (active) setDetailResult({ id: selectedId, refreshKey, detail, error: '' })
      })
      .catch((caught: unknown) => {
        if (active) {
          setDetailResult({
            id: selectedId,
            refreshKey,
            detail: null,
            error: caught instanceof Error ? caught.message : 'Unable to load the transfer.',
          })
        }
      })
    return () => {
      active = false
    }
  }, [selectedId, refreshKey])

  useRealtimeEvent('transfer:updated', () => setRefreshKey((key) => key + 1))

  const items = useMemo(() => listResult?.items ?? [], [listResult])
  const visible = useMemo(() => filterTransfers(items, filters), [items, filters])
  const transit = summariseTransit(items)
  const sites = useMemo(() => {
    const map = new Map<string, string>()
    for (const item of items) {
      map.set(item.fromSiteId, item.fromSiteCode)
      map.set(item.toSiteId, item.toSiteCode)
    }
    return [...map.entries()].sort((a, b) => a[1].localeCompare(b[1]))
  }, [items])

  const isListLoading = !listResult || listResult.refreshKey !== refreshKey
  const detail =
    selectedId && detailResult?.id === selectedId && detailResult.refreshKey === refreshKey
      ? detailResult
      : null

  function patchFilters(patch: Partial<TransferFilters>) {
    setFilters((current) => ({ ...current, ...patch }))
  }

  return (
    <section className="tb-page">
      <header className="tb-head">
        <h1 className="tb-title">Transfers &amp; stock in transit</h1>
        <Link className="tb-link" to="/transfers">
          Create a transfer →
        </Link>
      </header>

      <div className="tb-summary" aria-label="Stock in transit">
        <div className="tb-stat">
          <span className="tb-eyebrow">Units IN_TRANSIT</span>
          <strong className="tb-stat-value">{transit.units}</strong>
        </div>
        <div className="tb-stat">
          <span className="tb-eyebrow">Dispatched transfers</span>
          <strong className="tb-stat-value">{transit.transfers}</strong>
        </div>
        {STATUSES.map((status) => (
          <div className="tb-stat" key={status}>
            <span className="tb-eyebrow">{STATUS_LABEL[status]}</span>
            <strong className="tb-stat-value">{items.filter((item) => item.status === status).length}</strong>
          </div>
        ))}
      </div>

      {feedback && (
        <div
          className={`tb-alert tb-alert--${feedback.tone}`}
          role={feedback.tone === 'error' ? 'alert' : 'status'}
        >
          <span>{feedback.message}</span>
          <button className="tb-btn" onClick={() => setFeedback(null)} type="button">
            Dismiss
          </button>
        </div>
      )}
      {listResult?.error && (
        <div className="tb-alert tb-alert--error" role="alert">
          {listResult.error}
        </div>
      )}

      <section aria-label="Transfers" className="tb-card">
        <div className="tb-filters">
          <label>
            <span className="tb-eyebrow">Status</span>
            <select
              className="tb-input"
              onChange={(event) => patchFilters({ status: event.target.value as TransferStatus | '' })}
              value={filters.status}
            >
              <option value="">All</option>
              {STATUSES.map((status) => (
                <option key={status} value={status}>
                  {STATUS_LABEL[status]}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span className="tb-eyebrow">Source site</span>
            <select
              className="tb-input"
              onChange={(event) => patchFilters({ fromSiteId: event.target.value })}
              value={filters.fromSiteId}
            >
              <option value="">Any</option>
              {sites.map(([id, code]) => (
                <option key={id} value={id}>
                  {code}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span className="tb-eyebrow">Destination site</span>
            <select
              className="tb-input"
              onChange={(event) => patchFilters({ toSiteId: event.target.value })}
              value={filters.toSiteId}
            >
              <option value="">Any</option>
              {sites.map(([id, code]) => (
                <option key={id} value={id}>
                  {code}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span className="tb-eyebrow">Location name</span>
            <input
              className="tb-input"
              onChange={(event) => patchFilters({ location: event.target.value })}
              placeholder="Source or destination"
              value={filters.location}
            />
          </label>
          <button className="tb-btn" onClick={() => setFilters(EMPTY_FILTERS)} type="button">
            Clear
          </button>
          <button className="tb-btn" onClick={() => setRefreshKey((key) => key + 1)} type="button">
            Refresh
          </button>
        </div>

        <table className="tb-table">
          <thead>
            <tr>
              <th scope="col">Transfer</th>
              <th scope="col">Status</th>
              <th scope="col">From</th>
              <th scope="col">To</th>
              <th className="right" scope="col">
                Units
              </th>
              <th className="right" scope="col">
                In transit
              </th>
              <th className="right" scope="col">
                Action
              </th>
            </tr>
          </thead>
          <tbody>
            {isListLoading && (
              <tr>
                <td colSpan={7}>Loading transfers…</td>
              </tr>
            )}
            {!isListLoading && visible.length === 0 && (
              <tr>
                <td colSpan={7}>No transfers match these filters.</td>
              </tr>
            )}
            {visible.map((item) => {
              const action = nextAction(item.status)
              return (
                <tr key={item.id}>
                  <td className="tb-mono">{item.transferNo}</td>
                  <td>
                    <span className={`tb-badge tb-badge--${item.status}`}>{STATUS_LABEL[item.status]}</span>
                  </td>
                  <td>
                    {item.fromSiteCode}
                    <div className="tb-muted">{item.sourceLocations.join(', ') || '—'}</div>
                  </td>
                  <td>
                    {item.toSiteCode}
                    <div className="tb-muted">{item.destinationLocation ?? '—'}</div>
                  </td>
                  <td className="right tb-mono">{item.quantity}</td>
                  <td className="right tb-mono">{item.stockInTransit}</td>
                  <td className="right">
                    <button
                      className={action ? 'tb-btn tb-btn--primary' : 'tb-btn'}
                      onClick={() => setSelectedId(item.id)}
                      type="button"
                    >
                      {action === 'dispatch' ? 'Dispatch…' : action === 'receive' ? 'Receive…' : 'View'}
                    </button>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </section>

      {selectedId && !detail && (
        <p className="tb-muted">Loading transfer…</p>
      )}
      {selectedId && detail?.error && (
        <div className="tb-alert tb-alert--error" role="alert">
          {detail.error}
        </div>
      )}
      {detail?.detail && (
        <TransferActionPanel
          detail={detail.detail}
          key={`${detail.detail.transfer.id}-${detail.detail.transfer.status}`}
          onChanged={(message, tone) => {
            setFeedback({ tone, message })
            setSelectedId('')
            setRefreshKey((key) => key + 1)
          }}
          onClose={() => setSelectedId('')}
        />
      )}
    </section>
  )
}
