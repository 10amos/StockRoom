import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { ApiError, apiRequest } from '../api/client'
import { useAuth } from '../auth/useAuth'
import CountApprovalQueue from '../components/CountApprovalQueue'
import CountReviewPanel from '../components/CountReviewPanel'
import { useRealtime, useRealtimeEvent } from '../realtime/SocketProvider'
import { isApproverRole, parseSerials } from './stockCount'
import { useStockChanges } from '../realtime/useStockChanges'
import './CountsPage.css'

const ADJUSTMENT_REASONS = [
  'DAMAGED',
  'THEFT_SUSPECTED',
  'MISCOUNT',
  'FOUND',
  'WRONG_UNIT_RECEIVED',
  'OTHER',
] as const

type AdjustmentReason = (typeof ADJUSTMENT_REASONS)[number]

interface SiteOption {
  id: string
  code: string
  name: string
  siteType: 'CENTRAL' | 'STORE'
}

interface LocationOption {
  id: string
  code: string
  name: string
  isDefault: boolean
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

interface CountLineDraft {
  productId: string
  scannedIdentifier: string
  countedQty: string
  adjustmentReason: AdjustmentReason | ''
  reasonNote: string
}

interface CountSubmission {
  countId: string
  status: string
  requiresEscalation: boolean
  varianceCount?: number
}

const EMPTY_LINE: CountLineDraft = {
  productId: '',
  scannedIdentifier: '',
  countedQty: '0',
  adjustmentReason: '',
  reasonNote: '',
}

function getSubmitError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 403) return `Site permission denied: ${error.message}`
    if (error.status === 409) {
      return `This count can no longer be submitted as it is: ${error.message}`
    }
  }
  return error instanceof Error ? error.message : 'Unable to submit count.'
}

export default function CountsPage() {
  const { user } = useAuth()
  const { notify } = useRealtime()
  const toastTimerRef = useRef<number | null>(null)

  const [sites, setSites] = useState<SiteOption[]>([])
  const [locations, setLocations] = useState<LocationOption[]>([])
  const [products, setProducts] = useState<ProductOption[]>([])
  const [selectedSiteId, setSelectedSiteId] = useState('')
  const [selectedLocationId, setSelectedLocationId] = useState('')
  const [scopeLabel, setScopeLabel] = useState('MAIN-FLOOR')
  const [lines, setLines] = useState<CountLineDraft[]>([{ ...EMPTY_LINE }])
  const [isLoading, setIsLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [submission, setSubmission] = useState<CountSubmission | null>(null)
  const [submissionError, setSubmissionError] = useState('')

  const [activeCountId, setActiveCountId] = useState('')
  const [refreshKey, setRefreshKey] = useState(0)
  const [toastMessage, setToastMessage] = useState('')

  const canApprove = isApproverRole(user?.role)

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
    let active = true
    if (!selectedSiteId) return

    apiRequest<{ items: LocationOption[] }>(
      `/sites/${encodeURIComponent(selectedSiteId)}/locations`,
    )
      .then(({ items }) => {
        if (!active) return
        setLocations(items)
        const defaultLocation = items.find((location) => location.isDefault) ?? items[0]
        setSelectedLocationId(defaultLocation?.id ?? '')
      })
      .catch((error: unknown) => {
        if (active) {
          setLoadError(error instanceof Error ? error.message : 'Unable to load locations.')
        }
      })

    return () => {
      active = false
    }
  }, [selectedSiteId])

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current)
      }
    }
  }, [])

  useEffect(() => {
    let active = true
    Promise.all([
      apiRequest<{ items: SiteOption[] }>('/counts/sites'),
      apiRequest<{ items: ProductOption[] }>('/products'),
    ])
      .then(([siteResponse, productResponse]) => {
        if (!active) return
        setSites(siteResponse.items)
        setProducts(productResponse.items)
        if (siteResponse.items[0]?.id) {
          setSelectedSiteId((prev) => prev || siteResponse.items[0].id)
        }
        setLoadError('')
      })
      .catch((error: unknown) => {
        if (active) {
          setLoadError(
            error instanceof Error
              ? error.message
              : 'Unable to load sites and products.',
          )
        }
      })
      .finally(() => {
        if (active) setIsLoading(false)
      })

    return () => {
      active = false
    }
  }, [])

  useRealtimeEvent('count:escalated', (payload) => {
    setSubmission((current) =>
      current && current.countId === payload.countId
        ? { ...current, status: payload.status }
        : current,
    )
    setRefreshKey((key) => key + 1)
    notify(
      payload.status === 'APPROVED'
        ? 'Count approved'
        : payload.status === 'REJECTED'
          ? 'Count rejected'
          : 'Count pending approval',
      payload.scopeLabel
        ? `${payload.scopeLabel} (${payload.status})`
        : payload.status,
    )
  })

  useStockChanges((payload) => {
    void Promise.all([
      apiRequest<{ items: SiteOption[] }>('/counts/sites'),
      apiRequest<{ items: ProductOption[] }>('/products'),
    ])
      .then(([siteResponse, productResponse]) => {
        setSites(siteResponse.items)
        setProducts(productResponse.items)
      })
      .catch(() => {})
    notify(
      'Stock updated',
      payload.referenceNo
        ? `${payload.source.replace(/_/g, ' ')} · ${payload.referenceNo}`
        : payload.source.replace(/_/g, ' '),
    )
  })

  useRealtimeEvent('unit:status_changed', (payload) => {
    notify('Unit status changed', `Status: ${payload.status}`)
  })

  useRealtimeEvent('transfer:updated', (payload) => {
    notify(
      'Transfer updated',
      payload.transferNo
        ? `${payload.transferNo} (${payload.status})`
        : payload.status,
    )
  })

  function updateLine(index: number, patch: Partial<CountLineDraft>) {
    setLines((current) =>
      current.map((line, lineIndex) =>
        lineIndex === index ? { ...line, ...patch } : line,
      ),
    )
  }

  function addLine() {
    setLines((current) => [...current, { ...EMPTY_LINE }])
  }

  function removeLine(index: number) {
    setLines((current) =>
      current.length === 1
        ? [{ ...EMPTY_LINE }]
        : current.filter((_, lineIndex) => lineIndex !== index),
    )
  }

  const linesAreValid =
    lines.length > 0 &&
    lines.every(
      (line) => {
        const product = products.find((candidate) => candidate.id === line.productId)
        const { serials, duplicates } = parseSerials(line.scannedIdentifier)
        return (
          Boolean(product) &&
          Number.isInteger(Number(line.countedQty)) &&
          Number(line.countedQty) >= 0 &&
          duplicates.length === 0 &&
          (product?.is_serialized
            ? serials.length === Number(line.countedQty)
            : serials.length === 0) &&
          (line.adjustmentReason !== 'OTHER' || Boolean(line.reasonNote.trim()))
        )
      },
    )

  async function handleSubmitCount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setSubmissionError('')
    const savedDraftId = submission?.status === 'DRAFT' ? submission.countId : null
    if (
      !savedDraftId &&
      (!selectedSiteId || !selectedLocationId || !scopeLabel.trim() || !linesAreValid)
    ) {
      setSubmissionError(
        'Select a site and location, enter a count label, and complete all count lines.',
      )
      return
    }

    setIsSubmitting(true)
    try {
      let countId = savedDraftId
      if (!countId) {
        const draft = await apiRequest<CountSubmission>('/counts', {
          method: 'POST',
          body: JSON.stringify({
            siteId: selectedSiteId,
            locationId: selectedLocationId,
            scopeLabel: scopeLabel.trim(),
            lines: lines.map((line) => ({
              productId: line.productId,
              countedIdentifiers: parseSerials(line.scannedIdentifier).serials,
              countedQty: Number(line.countedQty),
              ...(line.adjustmentReason
                ? { adjustmentReason: line.adjustmentReason }
                : {}),
              ...(line.adjustmentReason === 'OTHER'
                ? { reasonNote: line.reasonNote.trim() }
                : {}),
            })),
          }),
        })
        countId = draft.countId
        setSubmission({ ...draft, status: 'DRAFT' })
        setLines([{ ...EMPTY_LINE }])
      }

      const result = await apiRequest<CountSubmission>(
        `/counts/${encodeURIComponent(countId)}/submit`,
        { method: 'POST' },
      )
      setSubmission(result)
      setActiveCountId(result.countId)
      setRefreshKey((key) => key + 1)
      showToast(`Count submitted (${result.status})`)
    } catch (error) {
      setSubmissionError(getSubmitError(error))
    } finally {
      setIsSubmitting(false)
    }
  }

  const hasSavedDraft = submission?.status === 'DRAFT'

  let statusBadgeTone: 'info' | 'warning' | 'success' = 'info'
  let statusBadgeText = 'Draft — Blind Count'
  if (submission) {
    if (submission.status === 'APPROVED') {
      statusBadgeTone = 'success'
      statusBadgeText =
        submission.varianceCount === 0
          ? 'Complete — No Variance'
          : 'Approved — Ledger Adjustments Posted'
    } else if (submission.status === 'DRAFT') {
      statusBadgeText = 'Draft — Ready to Submit'
    } else if (submission.status === 'REJECTED') {
      statusBadgeText = 'Rejected — No Ledger Changes'
    } else if (submission.requiresEscalation) {
      statusBadgeTone = 'warning'
      statusBadgeText = 'Escalated — Pending Central Approval'
    } else {
      statusBadgeTone = 'warning'
      statusBadgeText = 'Pending Approval'
    }
  }

  return (
    <section className="sc-page">
      {/* Top Session Bar */}
      <section aria-label="Stock Count Session" className="sc-session-bar">
        <div className="sc-session-meta">
          <label className="sc-session-field">
            <span className="sc-eyebrow">Site</span>
            <select
              className="sc-select"
              disabled={isLoading || hasSavedDraft}
              onChange={(e) => {
                setLocations([])
                setSelectedLocationId('')
                setSelectedSiteId(e.target.value)
              }}
              value={selectedSiteId}
            >
              <option value="">Select site…</option>
              {sites.map((site) => (
                <option key={site.id} value={site.id}>
                  {site.name} [{site.code}]
                </option>
              ))}
            </select>
          </label>

          <div aria-hidden="true" className="sc-divider" />

          <label className="sc-session-field">
            <span className="sc-eyebrow">Inventory Location</span>
            <select
              className="sc-select"
              disabled={isLoading || hasSavedDraft || locations.length === 0}
              onChange={(e) => setSelectedLocationId(e.target.value)}
              value={selectedLocationId}
            >
              <option value="">Select location…</option>
              {locations.map((location) => (
                <option key={location.id} value={location.id}>
                  {location.name} [{location.code}]
                </option>
              ))}
            </select>
          </label>

          <div aria-hidden="true" className="sc-divider" />

          <label className="sc-session-field">
            <span className="sc-eyebrow">Count Label</span>
            <input
              className="sc-input sc-input--mono"
              disabled={hasSavedDraft}
              onChange={(e) => setScopeLabel(e.target.value)}
              placeholder="MAIN-FLOOR"
              required
              type="text"
              value={scopeLabel}
            />
          </label>

          <div aria-hidden="true" className="sc-divider" />

          <div className="sc-session-field">
            <span className="sc-eyebrow">Session Status</span>
            <span
              className={`sc-badge sc-badge--${statusBadgeTone}`}
              role="status"
            >
              <span aria-hidden="true" className="sc-badge-dot" />
              <span>{statusBadgeText}</span>
            </span>
          </div>
        </div>
      </section>

      {loadError && (
        <div className="sc-alert sc-alert--error" role="alert">
          Could not load count setup: {loadError}
        </div>
      )}

      {submissionError && (
        <div className="sc-alert sc-alert--error" role="alert">
          {submissionError}
        </div>
      )}

      {submission && (
        <div
          className={`sc-alert ${
            submission.status === 'REJECTED' ? 'sc-alert--error' : 'sc-alert--success'
          }`}
          role="status"
        >
          <span>
            <strong>
              {submission.status === 'DRAFT'
                ? 'Count draft saved.'
                : submission.status === 'APPROVED'
                  ? 'Count complete.'
                  : submission.status === 'REJECTED'
                    ? 'Count rejected.'
                    : 'Count submitted.'}
            </strong>{' '}
            Count ID:{' '}
            <code className="sc-mono">{submission.countId}</code> · Status:{' '}
            <strong>{submission.status}</strong>
          </span>
          <span
            className={
              submission.requiresEscalation
                ? 'sc-badge sc-badge--error'
                : 'sc-badge sc-badge--success'
            }
          >
            <span aria-hidden="true" className="sc-badge-dot" />
            <span>
              {submission.requiresEscalation
                ? 'Requires Central Approval'
                : 'Standard Approval'}
            </span>
          </span>
        </div>
      )}

      {/* Main Card: Physical Stock Count Entry */}
      <section aria-label="Physical Stock Count" className="sc-card">
        <header className="sc-card-header">
          <div className="sc-card-title-row">
            <span aria-hidden="true" className="sc-icon-primary">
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
                <rect width="8" height="4" x="8" y="2" rx="1" ry="1" />
                <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
                <path d="m9 14 2 2 4-4" />
              </svg>
            </span>
            <h1 className="sc-card-title">
              Physical Stock Count — Blind Cycle Entry
            </h1>
          </div>

          <div className="sc-header-meta">
            <span className="sc-auditor-text">
              Audited by: {user?.fullName || 'Operator'}
            </span>
            <button
              className="sc-btn-secondary"
              disabled={hasSavedDraft}
              onClick={addLine}
              type="button"
            >
              + Add Line
            </button>
          </div>
        </header>

        <form onSubmit={(e) => void handleSubmitCount(e)}>
          <div className="sc-table-wrap">
            <table className="sc-table">
              <thead>
                <tr>
                  <th scope="col">Item Code / Product</th>
                  <th scope="col">Scanned IMEI / Serial (one per line)</th>
                  <th className="right" scope="col">
                    Physical Counted
                  </th>
                  <th scope="col">Adjustment Reason</th>
                  <th className="right" scope="col">
                    Remove
                  </th>
                </tr>
              </thead>
              <tbody>
                {lines.map((line, index) => (
                  <tr key={index}>
                    <td>
                      <select
                        aria-label={`Product for line ${index + 1}`}
                        className="sc-select"
                        disabled={hasSavedDraft}
                        onChange={(e) =>
                          updateLine(index, { productId: e.target.value })
                        }
                        required
                        value={line.productId}
                      >
                        <option value="">Select product…</option>
                        {products.map((product) => (
                          <option key={product.id} value={product.id}>
                            {product.sku} · {product.brand} {product.model_name}
                            {product.variant_spec
                              ? ` (${product.variant_spec})`
                              : ''}
                          </option>
                        ))}
                      </select>
                    </td>

                    <td>
                      <textarea
                        aria-label={`Scanned identifier for line ${index + 1}`}
                        className="sc-input sc-input--mono"
                        disabled={hasSavedDraft}
                        onChange={(e) =>
                          updateLine(index, {
                            scannedIdentifier: e.target.value,
                          })
                        }
                        placeholder="Scan one IMEI / serial per line..."
                        rows={3}
                        value={line.scannedIdentifier}
                      />
                    </td>

                    <td className="right">
                      <input
                        aria-label={`Physical counted quantity for line ${index + 1}`}
                        className="sc-input sc-input--num"
                        disabled={hasSavedDraft}
                        min={0}
                        onChange={(e) =>
                          updateLine(index, { countedQty: e.target.value })
                        }
                        required
                        step={1}
                        type="number"
                        value={line.countedQty}
                      />
                    </td>

                    <td>
                      <div className="sc-reason-stack">
                        <select
                          aria-label={`Adjustment reason for line ${index + 1}`}
                          className="sc-select"
                          disabled={hasSavedDraft}
                          onChange={(e) =>
                            updateLine(index, {
                              adjustmentReason: e.target.value as
                                | AdjustmentReason
                                | '',
                            })
                          }
                          value={line.adjustmentReason}
                        >
                          <option value="">None (Standard)</option>
                          {ADJUSTMENT_REASONS.map((reason) => (
                            <option key={reason} value={reason}>
                              {reason}
                            </option>
                          ))}
                        </select>

                        {line.adjustmentReason === 'OTHER' && (
                          <input
                            aria-label={`Reason note for line ${index + 1}`}
                            className="sc-input"
                            disabled={hasSavedDraft}
                            onChange={(e) =>
                              updateLine(index, { reasonNote: e.target.value })
                            }
                            placeholder="Explain OTHER reason..."
                            required
                            type="text"
                            value={line.reasonNote}
                          />
                        )}
                      </div>
                    </td>

                    <td className="right">
                      <button
                        aria-label={`Remove line ${index + 1}`}
                        className="sc-remove-btn"
                        disabled={hasSavedDraft}
                        onClick={() => removeLine(index)}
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
                ))}
              </tbody>
            </table>
          </div>

          <footer className="sc-card-footer">
            <div className="sc-notice" role="note">
              <strong>What happens when you submit:</strong> zero variance completes the count
              immediately. Any non-zero variance (a different quantity, or a missing or unexpected
              serial/IMEI) moves it to <strong>Pending approval</strong>.{' '}
              <strong>Live stock balances and the ledger are not changed</strong> until a manager
              approves.
            </div>
            <p className="sc-footer-hint">
              Blind Count Mode: System expected quantities remain hidden during
              entry to ensure independent verification.
            </p>
            <button
              className="sc-btn-primary"
              disabled={
                isSubmitting ||
                isLoading ||
                (!hasSavedDraft && locations.length === 0)
              }
              type="submit"
            >
              {isSubmitting
                ? 'Submitting…'
                : hasSavedDraft
                  ? 'Retry Count Submission'
                  : 'Submit Physical Count'}
            </button>
          </footer>
        </form>
      </section>

      {activeCountId && (
        <CountReviewPanel
          countId={activeCountId}
          onChanged={() => {
            setRefreshKey((key) => key + 1)
            showToast('Adjustment approved and posted to the ledger')
          }}
          refreshKey={refreshKey}
          role={user?.role}
        />
      )}

      {canApprove && (
        <CountApprovalQueue
          onReview={setActiveCountId}
          refreshKey={refreshKey}
          selectedId={activeCountId}
        />
      )}

      {toastMessage && (
        <div aria-live="polite" className="sc-toast" role="status">
          <span aria-hidden="true" className="sc-toast-icon">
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
