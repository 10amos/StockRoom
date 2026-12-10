import { useEffect, useRef, useState } from 'react'
import { ApiError, apiRequest } from '../api/client'
import type { CountDetail } from '../pages/stockCount'
import {
  ADJUSTMENT_KIND_LABEL,
  describeApprovalError,
  summariseAdjustments,
} from '../pages/stockCount'

interface CountApprovalModalProps {
  count: CountDetail
  onClose: () => void
  onApproved: (countId: string) => void
}

export default function CountApprovalModal({ count, onClose, onApproved }: CountApprovalModalProps) {
  const [isApproving, setIsApproving] = useState(false)
  const [error, setError] = useState('')
  const inFlightRef = useRef(false)
  const cancelRef = useRef<HTMLButtonElement>(null)

  const adjustments = count.lines.flatMap((line) =>
    line.adjustments.map((adjustment) => ({ line, adjustment })),
  )
  const totals = summariseAdjustments(count.lines)

  useEffect(() => {
    cancelRef.current?.focus()
  }, [])

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && !inFlightRef.current) onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  async function approve() {
    if (inFlightRef.current) return
    inFlightRef.current = true
    setIsApproving(true)
    setError('')
    try {
      await apiRequest(`/counts/${encodeURIComponent(count.id)}/approve`, { method: 'POST' })
      onApproved(count.id)
    } catch (caught) {
      setError(
        caught instanceof ApiError
          ? describeApprovalError(caught.status, caught.message)
          : caught instanceof Error
            ? caught.message
            : 'Unable to approve count.',
      )
      inFlightRef.current = false
      setIsApproving(false)
    }
  }

  return (
    <div className="sc-modal-backdrop" role="presentation">
      <div
        aria-describedby="sc-approve-desc"
        aria-labelledby="sc-approve-title"
        aria-modal="true"
        className="sc-modal"
        role="dialog"
      >
        <h2 className="sc-card-title" id="sc-approve-title">
          Approve adjustment — {count.scopeLabel}
        </h2>
        <p className="sc-muted" id="sc-approve-desc">
          Approving posts the entries below to the append-only movement ledger and updates unit
          states at {count.locationName ?? 'the counted location'} ({count.siteName}). Ledger
          entries cannot be edited afterwards.
        </p>

        <p className="sc-modal-totals">
          {totals.unitsLeaving} unit(s) leave stock · {totals.unitsArriving} unit(s) enter stock ·
          quantity adjustment {totals.quantityDelta > 0 ? '+' : ''}
          {totals.quantityDelta}
        </p>

        {totals.blocked > 0 && (
          <div className="sc-alert sc-alert--error" role="alert">
            {totals.blocked} unit(s) are in a state this count cannot reconcile (for example in
            transit or sold). Approval will be refused until they are resolved.
          </div>
        )}

        <div className="sc-table-wrap sc-modal-table">
          <table className="sc-table">
            <thead>
              <tr>
                <th scope="col">Action</th>
                <th scope="col">Unit / product</th>
                <th scope="col">State</th>
                <th scope="col">Location</th>
                <th className="right" scope="col">
                  Ledger
                </th>
              </tr>
            </thead>
            <tbody>
              {adjustments.length === 0 && (
                <tr>
                  <td colSpan={5}>No adjustments are listed for this count.</td>
                </tr>
              )}
              {adjustments.map(({ line, adjustment }, index) => (
                <tr key={`${line.id}-${index}`}>
                  <td>{ADJUSTMENT_KIND_LABEL[adjustment.kind]}</td>
                  <td>
                    <span className="sc-mono">{adjustment.identifier ?? line.sku}</span>
                    <div className="sc-muted">{line.productName}</div>
                  </td>
                  <td>
                    {adjustment.fromStatus || adjustment.toStatus
                      ? `${adjustment.fromStatus ?? 'New'} → ${adjustment.toStatus ?? '—'}`
                      : 'Unchanged'}
                  </td>
                  <td>
                    {adjustment.fromLocation ?? '—'} → {adjustment.toLocation ?? '—'}
                  </td>
                  <td className="right sc-mono">
                    {adjustment.delta > 0 ? `+${adjustment.delta}` : adjustment.delta}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="sc-muted">
          This preview is computed from current records. If any affected unit moves before you
          approve, the server refuses the approval and the count must be recounted.
        </p>

        {error && (
          <div className="sc-alert sc-alert--error" role="alert">
            {error}
          </div>
        )}

        <div className="sc-modal-actions">
          <button
            className="sc-btn-secondary"
            disabled={isApproving}
            onClick={onClose}
            ref={cancelRef}
            type="button"
          >
            Cancel
          </button>
          <button
            className="sc-btn-primary"
            disabled={isApproving || totals.blocked > 0}
            onClick={() => void approve()}
            type="button"
          >
            {isApproving ? 'Posting adjustments…' : 'Confirm & post adjustments'}
          </button>
        </div>
      </div>
    </div>
  )
}
