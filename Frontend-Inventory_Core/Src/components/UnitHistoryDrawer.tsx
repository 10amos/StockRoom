import { useEffect, useState } from 'react'
import { apiRequest } from '../api/client'
import {
  UNIT_STATUS_LABELS,
  formatTimestamp,
  formatUnitLocation,
} from '../types/inventory'
import type { UnitHistoryResponse } from '../types/inventory'

interface UnitHistoryDrawerProps {
  unitId: string | null
  refreshKey?: number
  onClose: () => void
}

function getMetadataSummary(metadata: Record<string, unknown> | null): string | null {
  if (!metadata) return null

  const parts: string[] = []
  if (typeof metadata.billNumber === 'string' && metadata.billNumber) {
    parts.push(`Bill: ${metadata.billNumber}`)
  }
  if (typeof metadata.saleType === 'string' && metadata.saleType) {
    parts.push(`Sale type: ${metadata.saleType}`)
  }
  if (
    typeof metadata.serviceCentreName === 'string' &&
    metadata.serviceCentreName
  ) {
    parts.push(`Service centre: ${metadata.serviceCentreName}`)
  }
  if (typeof metadata.jobSheetNumber === 'string' && metadata.jobSheetNumber) {
    parts.push(`Job sheet / RMA: ${metadata.jobSheetNumber}`)
  }
  if (
    typeof metadata.replacementUnitId === 'string' &&
    metadata.replacementUnitId
  ) {
    parts.push(`Replacement unit: ${metadata.replacementUnitId}`)
  }
  if (typeof metadata.replacesUnitId === 'string' && metadata.replacesUnitId) {
    parts.push(`Replaces unit: ${metadata.replacesUnitId}`)
  }
  return parts.length > 0 ? parts.join(' · ') : null
}

interface DrawerFetchState {
  requestKey: string
  data: UnitHistoryResponse | null
  error: string
}

export default function UnitHistoryDrawer({
  unitId,
  refreshKey = 0,
  onClose,
}: UnitHistoryDrawerProps) {
  const [fetchState, setFetchState] = useState<DrawerFetchState | null>(null)
  const requestKey = unitId ? `${unitId}:${refreshKey}` : null

  useEffect(() => {
    if (!unitId) return

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        onClose()
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [onClose, unitId])

  useEffect(() => {
    if (!unitId || !requestKey) return

    let cancelled = false

    apiRequest<UnitHistoryResponse>(`/units/${encodeURIComponent(unitId)}/history`)
      .then((response) => {
        if (!cancelled) {
          setFetchState({ requestKey, data: response, error: '' })
        }
      })
      .catch((fetchError) => {
        if (!cancelled) {
          setFetchState({
            requestKey,
            data: null,
            error:
              fetchError instanceof Error
                ? fetchError.message
                : 'Failed to load unit history.',
          })
        }
      })

    return () => {
      cancelled = true
    }
  }, [unitId, requestKey])

  if (!unitId || !requestKey) return null

  const isLoading = fetchState?.requestKey !== requestKey
  const data = fetchState?.requestKey === requestKey ? fetchState.data : null
  const error = fetchState?.requestKey === requestKey ? fetchState.error : ''

  const unit = data?.unit
  const history = data?.history ?? []

  return (
    <div className="drawer-backdrop" onClick={onClose} role="presentation">
      <aside
        aria-labelledby="unit-drawer-title"
        aria-modal="true"
        className="unit-drawer"
        onClick={(event) => event.stopPropagation()}
        role="dialog"
      >
        <header className="drawer-header">
          <div>
            <p className="eyebrow">Unit history</p>
            <h2 id="unit-drawer-title">
              {unit
                ? `${unit.brand} ${unit.model_name}`
                : 'Loading unit details…'}
            </h2>
            {unit && (
              <p className="drawer-subtitle">
                <span>{unit.sku}</span>
                {unit.variant_spec ? <span> · {unit.variant_spec}</span> : null}
              </p>
            )}
          </div>
          <button
            aria-label="Close unit history"
            className="ghost-button"
            onClick={onClose}
            type="button"
          >
            Close
          </button>
        </header>

        <div className="drawer-body">
          {isLoading && <p className="panel-status">Loading unit history…</p>}

          {error && (
            <div className="inline-alert error" role="alert">
              {error}
            </div>
          )}

          {unit && !isLoading && (
            <>
              {unit.needs_correction && (
                <div className="inline-alert warning" role="status">
                  <div className="alert-heading-row">
                    <span className="badge badge-warning">Check Fix</span>
                    <strong>Quarantined for IMEI/Serial correction</strong>
                  </div>
                  {unit.correction_reason && (
                    <p className="alert-detail">{unit.correction_reason}</p>
                  )}
                </div>
              )}

              <dl className="unit-meta-grid">
                <div>
                  <dt>Status</dt>
                  <dd>
                    <span className={`badge status-${unit.status.toLowerCase()}`}>
                      {UNIT_STATUS_LABELS[unit.status]}
                    </span>
                  </dd>
                </div>
                <div>
                  <dt>Location</dt>
                  <dd>
                    {formatUnitLocation(
                      unit.status,
                      unit.site_code,
                      unit.site_name,
                    )}
                  </dd>
                </div>
                <div>
                  <dt>Primary IMEI</dt>
                  <dd className="mono">{unit.imei_primary || '—'}</dd>
                </div>
                <div>
                  <dt>Secondary IMEI</dt>
                  <dd className="mono">{unit.imei_secondary || '—'}</dd>
                </div>
                <div>
                  <dt>Maker&apos;s serial</dt>
                  <dd className="mono">{unit.serial_number || '—'}</dd>
                </div>
                {(unit.bill_number || unit.status === 'SOLD') && (
                  <div>
                    <dt>Bill number</dt>
                    <dd className="mono">{unit.bill_number || '—'}</dd>
                  </div>
                )}
              </dl>

              <section aria-label="Movement and status timeline" className="history-section">
                <h3>Movement &amp; Status Timeline</h3>
                {history.length === 0 ? (
                  <p className="panel-status">No history events recorded yet.</p>
                ) : (
                  <ol className="history-timeline">
                    {history.map((entry) => {
                      const metadataSummary = getMetadataSummary(entry.metadata)
                      return (
                        <li className="history-item" key={entry.id}>
                          <div className="history-item-top">
                            <span className="history-transition">
                              {entry.from_status
                                ? `${UNIT_STATUS_LABELS[entry.from_status]} → ${UNIT_STATUS_LABELS[entry.to_status]}`
                                : UNIT_STATUS_LABELS[entry.to_status]}
                            </span>
                            <time dateTime={entry.created_at}>
                              {formatTimestamp(entry.created_at)}
                            </time>
                          </div>
                          {entry.reason && (
                            <p className="history-reason">{entry.reason}</p>
                          )}
                          <div className="history-meta">
                            <span>By {entry.actor_name || 'System'}</span>
                            {metadataSummary && <span> · {metadataSummary}</span>}
                          </div>
                        </li>
                      )
                    })}
                  </ol>
                )}
              </section>
            </>
          )}
        </div>
      </aside>
    </div>
  )
}
