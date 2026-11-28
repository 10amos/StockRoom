import { useEffect, useRef, useState } from 'react'
import type { FormEvent, KeyboardEvent } from 'react'
import { ApiError, apiRequest } from '../api/client'
import { useAuth } from '../auth/useAuth'
import { useRealtime, useRealtimeEvent } from '../realtime/SocketProvider'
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
}

const EMPTY_LINE: CountLineDraft = {
  productId: '',
  scannedIdentifier: '',
  countedQty: '0',
  adjustmentReason: '',
  reasonNote: '',
}

function getApprovalError(error: unknown, role: string | undefined): string {
  if (error instanceof ApiError) {
    if (error.status === 403) {
      if (
        role === 'STORE_MANAGER' &&
        error.message.toLowerCase().includes('missing or cross-site')
      ) {
        return `Escalation restriction: Store Managers cannot approve counts flagged for missing or cross-site units. ${error.message}`
      }
      return `Approval not permitted: ${error.message}`
    }
    if (error.status === 409) {
      return `This count has already been approved: ${error.message}`
    }
    if (error.status === 404) {
      return `Count not found: ${error.message}`
    }
  }
  return error instanceof Error ? error.message : 'Unable to approve count.'
}

export default function CountsPage() {
  const { user } = useAuth()
  const { notify } = useRealtime()
  const quantityInputRefs = useRef<Array<HTMLInputElement | null>>([])
  const [sites, setSites] = useState<SiteOption[]>([])
  const [products, setProducts] = useState<ProductOption[]>([])
  const [selectedSiteId, setSelectedSiteId] = useState('')
  const [scopeLabel, setScopeLabel] = useState('')
  const [lines, setLines] = useState<CountLineDraft[]>([{ ...EMPTY_LINE }])
  const [isLoading, setIsLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [submission, setSubmission] = useState<CountSubmission | null>(null)
  const [submissionError, setSubmissionError] = useState('')

  const [approvalCountId, setApprovalCountId] = useState('')
  const [approvalError, setApprovalError] = useState('')
  const [approvalNotice, setApprovalNotice] = useState('')
  const [isApproving, setIsApproving] = useState(false)
  const canApprove =
    user?.role === 'ADMINISTRATOR' ||
    user?.role === 'CENTRAL_STORE' ||
    user?.role === 'STORE_MANAGER'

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
    notify(
      payload.status === 'APPROVED' ? 'Escalated count approved' : 'Count escalated',
      payload.scopeLabel ? `${payload.scopeLabel} (${payload.status})` : payload.status,
    )
  })

  useRealtimeEvent('stock:updated', (payload) => {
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
      payload.transferNo ? `${payload.transferNo} (${payload.status})` : payload.status,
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

  function handleScannerEnter(
    event: KeyboardEvent<HTMLInputElement>,
    index: number,
  ) {
    if (event.key !== 'Enter') return
    event.preventDefault()
    quantityInputRefs.current[index]?.focus()
    quantityInputRefs.current[index]?.select()
  }

  const linesAreValid =
    lines.length > 0 &&
    lines.every(
      (line) =>
        Boolean(line.productId) &&
        Number.isInteger(Number(line.countedQty)) &&
        Number(line.countedQty) >= 0 &&
        (line.adjustmentReason !== 'OTHER' || Boolean(line.reasonNote.trim())),
    )

  async function handleSubmitCount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setSubmissionError('')
    setSubmission(null)
    if (!selectedSiteId || !scopeLabel.trim() || !linesAreValid) return

    setIsSubmitting(true)
    try {
      const result = await apiRequest<CountSubmission>('/counts', {
        method: 'POST',
        body: JSON.stringify({
          siteId: selectedSiteId,
          scopeLabel: scopeLabel.trim(),
          lines: lines.map((line) => ({
            productId: line.productId,
            ...(line.scannedIdentifier.trim()
              ? { scannedIdentifier: line.scannedIdentifier.trim() }
              : {}),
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
      setSubmission(result)
      setLines([{ ...EMPTY_LINE }])
    } catch (error) {
      setSubmissionError(
        error instanceof ApiError && error.status === 403
          ? `Site permission denied: ${error.message}`
          : error instanceof Error
            ? error.message
            : 'Unable to submit count.',
      )
    } finally {
      setIsSubmitting(false)
    }
  }

  async function handleApprove(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setApprovalError('')
    setApprovalNotice('')
    setIsApproving(true)
    try {
      const result = await apiRequest<{
        countId: string
        status: string
      }>(`/counts/${encodeURIComponent(approvalCountId.trim())}/approve`, {
        method: 'POST',
      })
      setApprovalNotice(`Count ${result.countId} approved successfully.`)
    } catch (error) {
      setApprovalError(getApprovalError(error, user?.role))
    } finally {
      setIsApproving(false)
    }
  }

  return (
    <section className="counts-page">
      <header className="counts-heading">
        <div>
          <p className="eyebrow">Inventory control</p>
          <h1>Stock Counts &amp; Adjustments</h1>
          <p className="counts-subtitle">
            {user?.companyCode} · Blind counts keep live system quantities hidden during entry
          </p>
        </div>
        <span className="blind-count-tag">Blind count</span>
      </header>

      {loadError && (
        <div className="count-banner error" role="alert">
          Could not load count setup: {loadError}
        </div>
      )}
      {submissionError && (
        <div className="count-banner error" role="alert">
          {submissionError}
        </div>
      )}
      {submission && (
        <div className="count-banner success" role="status">
          <strong>Count submitted.</strong> Count ID: <code>{submission.countId}</code>
          <span>Status: {submission.status}</span>
          <span
            className={
              submission.requiresEscalation
                ? 'escalation-flag required'
                : 'escalation-flag clear'
            }
          >
            {submission.requiresEscalation
              ? 'Requires escalation'
              : 'No escalation required'}
          </span>
        </div>
      )}

      <form className="count-entry-panel" onSubmit={handleSubmitCount}>
        <div className="count-panel-heading">
          <div>
            <p className="step-label">Count entry</p>
            <h2>Submit a blind / partial count</h2>
          </div>
          <p className="blind-reminder">
            System quantity is intentionally not shown.
          </p>
        </div>

        <div className="count-context-grid">
          <label className="count-field">
            <span>Count site</span>
            <select
              disabled={isLoading || sites.length === 0 || isSubmitting}
              onChange={(event) => setSelectedSiteId(event.target.value)}
              required
              value={selectedSiteId}
            >
              <option value="">
                {isLoading ? 'Loading assigned sites…' : 'Select site'}
              </option>
              {sites.map((site) => (
                <option key={site.id} value={site.id}>
                  {site.code} — {site.name}
                </option>
              ))}
            </select>
          </label>
          <label className="count-field">
            <span>Scope label</span>
            <input
              autoComplete="off"
              onChange={(event) => setScopeLabel(event.target.value)}
              placeholder="Shelf A3, accessories, receiving zone…"
              required
              value={scopeLabel}
            />
          </label>
        </div>

        <div className="count-lines-heading">
          <div>
            <p className="step-label">Count lines</p>
            <h2>Observed products and quantities</h2>
          </div>
          <button className="count-add-line" onClick={addLine} type="button">
            + Add line
          </button>
        </div>

        <div className="count-lines">
          {lines.map((line, index) => {
            const product = products.find((item) => item.id === line.productId)
            return (
              <div className="count-line" key={`count-line-${index}`}>
                <label className="count-field count-product-field">
                  <span>Product</span>
                  <select
                    disabled={isLoading}
                    onChange={(event) =>
                      updateLine(index, { productId: event.target.value })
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
                <label className="count-field scanner-field">
                  <span>Scan identifier <em>optional · Enter to continue</em></span>
                  <input
                    autoComplete="off"
                    onChange={(event) =>
                      updateLine(index, { scannedIdentifier: event.target.value })
                    }
                    onKeyDown={(event) => handleScannerEnter(event, index)}
                    placeholder={
                      product?.is_serialized
                        ? 'Scan serial / IMEI'
                        : 'Optional barcode'
                    }
                    value={line.scannedIdentifier}
                  />
                </label>
                <label className="count-field quantity-field">
                  <span>Counted qty</span>
                  <input
                    min={0}
                    onChange={(event) =>
                      updateLine(index, { countedQty: event.target.value })
                    }
                    ref={(element) => {
                      quantityInputRefs.current[index] = element
                    }}
                    required
                    type="number"
                    value={line.countedQty}
                  />
                </label>
                <label className="count-field reason-field">
                  <span>Adjustment reason</span>
                  <select
                    onChange={(event) =>
                      updateLine(index, {
                        adjustmentReason: event.target.value as AdjustmentReason | '',
                        reasonNote:
                          event.target.value === 'OTHER' ? line.reasonNote : '',
                      })
                    }
                    value={line.adjustmentReason}
                  >
                    <option value="">No adjustment reason</option>
                    {ADJUSTMENT_REASONS.map((reason) => (
                      <option key={reason} value={reason}>
                        {reason.replaceAll('_', ' ')}
                      </option>
                    ))}
                  </select>
                </label>
                {line.adjustmentReason === 'OTHER' && (
                  <label className="count-field reason-note-field">
                    <span>Reason note <em>required</em></span>
                    <input
                      onChange={(event) =>
                        updateLine(index, { reasonNote: event.target.value })
                      }
                      placeholder="Explain the adjustment reason"
                      required
                      value={line.reasonNote}
                    />
                  </label>
                )}
                <button
                  aria-label={`Remove count line ${index + 1}`}
                  className="count-remove-line"
                  onClick={() => removeLine(index)}
                  type="button"
                >
                  Remove
                </button>
              </div>
            )
          })}
        </div>

        <footer className="count-submit-footer">
          <p>
            {lines.length} count line{lines.length === 1 ? '' : 's'} · counts remain
            pending approval after submission
          </p>
          <button
            className="count-submit-button"
            disabled={
              isSubmitting ||
              isLoading ||
              !selectedSiteId ||
              !scopeLabel.trim() ||
              !linesAreValid
            }
            type="submit"
          >
            {isSubmitting ? 'Submitting count…' : 'Submit count'}
          </button>
        </footer>
      </form>

      {canApprove && (
        <section className="approval-panel">
          <div className="count-panel-heading">
            <div>
              <p className="step-label">Approval</p>
              <h2>Approve a submitted count</h2>
            </div>
            <span className="approval-role">Authorized approvers</span>
          </div>
          <p className="approval-description">
            Enter the count ID from the submission result. Approval applies count
            adjustments to site stock.
          </p>
          {approvalError && (
            <div className="count-banner error" role="alert">
              {approvalError}
            </div>
          )}
          {approvalNotice && (
            <div className="count-banner success" role="status">
              {approvalNotice}
            </div>
          )}
          <form className="approval-form" onSubmit={handleApprove}>
            <label className="count-field">
              <span>Submitted count ID</span>
              <input
                autoComplete="off"
                onChange={(event) => setApprovalCountId(event.target.value)}
                placeholder="Paste count ID"
                required
                value={approvalCountId}
              />
            </label>
            <button
              className="approve-button"
              disabled={isApproving || !approvalCountId.trim()}
              type="submit"
            >
              {isApproving ? 'Approving…' : 'Approve count'}
            </button>
          </form>
        </section>
      )}
    </section>
  )
}
