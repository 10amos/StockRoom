import { useCallback, useEffect, useState } from 'react'
import { ApiError, apiRequest } from '../api/client'
import type { CountDetail, CountStatus } from '../pages/stockCount'
import { canApproveCount, countHasVariance, isApproverRole, STATUS_LABEL } from '../pages/stockCount'
import CountApprovalModal from './CountApprovalModal'
import CountVarianceTable from './CountVarianceTable'

interface CountReviewPanelProps {
  countId: string
  refreshKey: number
  role: string | undefined
  onChanged: () => void
}

interface LoadResult {
  countId: string
  refreshKey: number
  detail: CountDetail | null
  error: string
}

const BADGE_TONE: Record<CountStatus, string> = {
  DRAFT: 'info',
  PENDING_APPROVAL: 'warning',
  APPROVED: 'success',
  REJECTED: 'error',
}

export default function CountReviewPanel({
  countId,
  refreshKey,
  role,
  onChanged,
}: CountReviewPanelProps) {
  const [result, setResult] = useState<LoadResult | null>(null)
  const [isModalOpen, setIsModalOpen] = useState(false)
  const [approvedId, setApprovedId] = useState('')

  useEffect(() => {
    let active = true
    apiRequest<CountDetail>(`/counts/${encodeURIComponent(countId)}`)
      .then((detail) => {
        if (active) setResult({ countId, refreshKey, detail, error: '' })
      })
      .catch((caught: unknown) => {
        if (!active) return
        setResult({
          countId,
          refreshKey,
          detail: null,
          error:
            caught instanceof ApiError && caught.status === 404
              ? 'This count was not found or is not visible to you.'
              : caught instanceof Error
                ? caught.message
                : 'Unable to load the count.',
        })
      })
    return () => {
      active = false
    }
  }, [countId, refreshKey])

  const closeModal = useCallback(() => setIsModalOpen(false), [])

  const isLoading = !result || result.countId !== countId || result.refreshKey !== refreshKey
  const detail = result?.countId === countId ? result.detail : null

  if (!detail) {
    return (
      <section aria-label="Count review" className="sc-card">
        <div className="sc-card-body">
          {isLoading ? (
            <p className="sc-muted">Loading count…</p>
          ) : (
            <div className="sc-alert sc-alert--error" role="alert">
              {result?.error}
            </div>
          )}
        </div>
      </section>
    )
  }

  const submitted = detail.status !== 'DRAFT'
  const approval = canApproveCount(role, detail)
  const hasVariance = countHasVariance(detail.lines)

  return (
    <section aria-label="Count review" className="sc-card">
      <header className="sc-card-header">
        <div className="sc-card-title-row">
          <h2 className="sc-card-title">
            {detail.scopeLabel} · {detail.locationName ?? 'Unassigned location'}
          </h2>
          <span className={`sc-badge sc-badge--${BADGE_TONE[detail.status]}`} role="status">
            <span aria-hidden="true" className="sc-badge-dot" />
            <span>{STATUS_LABEL[detail.status]}</span>
          </span>
          {detail.requiresEscalation && (
            <span className="sc-badge sc-badge--error">Requires central approval</span>
          )}
        </div>
        <span className="sc-auditor-text">
          {detail.siteName} · <span className="sc-mono">{detail.id}</span>
        </span>
      </header>

      <div className="sc-card-body">
        {detail.status === 'PENDING_APPROVAL' && (
          <div className="sc-alert sc-alert--warning" role="status">
            Variance found. Live stock balances and the ledger are unchanged until a manager
            approves this count.
          </div>
        )}
        {detail.status === 'APPROVED' && (
          <div className="sc-alert sc-alert--success" role="status">
            {hasVariance
              ? 'Approved. Adjustment entries were posted to the ledger and unit states updated.'
              : 'Complete — no variance, so no stock changes were needed.'}
          </div>
        )}
        {detail.status === 'REJECTED' && (
          <div className="sc-alert sc-alert--error" role="status">
            Rejected — no ledger changes were made.
            {detail.rejectionReason ? ` Reason: ${detail.rejectionReason}` : ''}
          </div>
        )}
        {approvedId === detail.id && detail.status === 'APPROVED' && (
          <div className="sc-alert sc-alert--success" role="status">
            Adjustment approved just now.
          </div>
        )}

        <CountVarianceTable lines={detail.lines} submitted={submitted} />

        {detail.status === 'PENDING_APPROVAL' && (
          <div className="sc-review-actions">
            {!approval.allowed && approval.reason && (
              <p className="sc-muted" role="note">
                {approval.reason}
              </p>
            )}
            {isApproverRole(role) && (
              <button
                className="sc-btn-primary"
                disabled={!approval.allowed}
                onClick={() => setIsModalOpen(true)}
                type="button"
              >
                Approve Adjustment
              </button>
            )}
          </div>
        )}
      </div>

      {isModalOpen && (
        <CountApprovalModal
          count={detail}
          onApproved={(id) => {
            setIsModalOpen(false)
            setApprovedId(id)
            onChanged()
          }}
          onClose={closeModal}
        />
      )}
    </section>
  )
}
