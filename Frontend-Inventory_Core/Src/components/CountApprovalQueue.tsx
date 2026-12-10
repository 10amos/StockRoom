import { useEffect, useState } from 'react'
import { apiRequest } from '../api/client'
import type { CountListItem } from '../pages/stockCount'

interface CountApprovalQueueProps {
  refreshKey: number
  selectedId: string
  onReview: (countId: string) => void
}

interface QueueResult {
  refreshKey: number
  items: CountListItem[]
  error: string
}

export default function CountApprovalQueue({
  refreshKey,
  selectedId,
  onReview,
}: CountApprovalQueueProps) {
  const [result, setResult] = useState<QueueResult | null>(null)

  useEffect(() => {
    let active = true
    apiRequest<{ items: CountListItem[] }>('/counts?status=PENDING_APPROVAL')
      .then(({ items }) => {
        if (active) setResult({ refreshKey, items, error: '' })
      })
      .catch((caught: unknown) => {
        if (active) {
          setResult({
            refreshKey,
            items: [],
            error: caught instanceof Error ? caught.message : 'Unable to load the approval queue.',
          })
        }
      })
    return () => {
      active = false
    }
  }, [refreshKey])

  const isLoading = !result || result.refreshKey !== refreshKey

  return (
    <section aria-label="Approval queue" className="sc-card">
      <header className="sc-card-header">
        <h2 className="sc-card-title">Approval queue — counts pending approval</h2>
        <span className="sc-auditor-text">{isLoading ? 'Loading…' : `${result.items.length} pending`}</span>
      </header>
      {result?.error && (
        <div className="sc-alert sc-alert--error" role="alert">
          {result.error}
        </div>
      )}
      <div className="sc-table-wrap">
        <table className="sc-table">
          <thead>
            <tr>
              <th scope="col">Count</th>
              <th scope="col">Site / location</th>
              <th scope="col">Submitted</th>
              <th className="right" scope="col">
                Lines with variance
              </th>
              <th className="right" scope="col">
                Review
              </th>
            </tr>
          </thead>
          <tbody>
            {!isLoading && result.items.length === 0 && !result.error && (
              <tr>
                <td colSpan={5}>No counts are waiting for approval.</td>
              </tr>
            )}
            {result?.items.map((item) => (
              <tr key={item.id}>
                <td>
                  <strong>{item.scopeLabel}</strong>
                  {item.requiresEscalation && (
                    <span className="sc-badge sc-badge--error"> Central approval</span>
                  )}
                </td>
                <td>
                  {item.siteName} · {item.locationName ?? '—'}
                </td>
                <td>{item.submittedAt ? new Date(item.submittedAt).toLocaleString() : '—'}</td>
                <td className="right sc-mono">
                  {item.varianceCount} / {item.lineCount}
                </td>
                <td className="right">
                  <button
                    className="sc-btn-secondary"
                    disabled={item.id === selectedId}
                    onClick={() => onReview(item.id)}
                    type="button"
                  >
                    {item.id === selectedId ? 'Reviewing' : 'Review & approve'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}
