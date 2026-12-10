import { useRef, useState } from 'react'
import { ApiError, apiRequest } from '../api/client'
import type { ReceiveLineState, TransferDetail, TransferDetailItem } from '../pages/transferBoard'
import {
  buildReceivePayload,
  describeTransitionError,
  dispatchBlockers,
  identifierOf,
  isStaleTransition,
  matchesSerial,
  nextAction,
} from '../pages/transferBoard'

interface TransferActionPanelProps {
  detail: TransferDetail
  onClose: () => void
  /** Called after any attempt that may have changed server state. */
  onChanged: (message: string, tone: 'success' | 'error') => void
}

function defaultLine(item: TransferDetailItem): ReceiveLineState {
  return { scanned: '', notReceived: false, quantity: String(item.dispatchedQty) }
}

export default function TransferActionPanel({ detail, onClose, onChanged }: TransferActionPanelProps) {
  const { transfer, items } = detail
  const action = nextAction(transfer.status)
  const [lines, setLines] = useState<Record<string, ReceiveLineState>>({})
  const [managerNote, setManagerNote] = useState('')
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [banner, setBanner] = useState('')
  const [isBusy, setIsBusy] = useState(false)
  const inFlightRef = useRef(false)

  const blockers = transfer.status === 'draft' ? dispatchBlockers(items) : []

  function lineState(item: TransferDetailItem): ReceiveLineState {
    return lines[item.transferItemId] ?? defaultLine(item)
  }

  function patchLine(item: TransferDetailItem, patch: Partial<ReceiveLineState>) {
    setLines((current) => ({ ...current, [item.transferItemId]: { ...lineState(item), ...patch } }))
  }

  async function run() {
    if (!action || inFlightRef.current) return
    let body: string | undefined
    if (action === 'receive') {
      const built = buildReceivePayload(items, lines, managerNote)
      setErrors(built.errors)
      if (!built.payload) {
        setBanner(
          built.needsNote && Object.keys(built.errors).length === 0
            ? 'Some units are short. Add a manager note explaining the shortfall.'
            : 'Fix the highlighted lines before receiving.',
        )
        return
      }
      body = JSON.stringify(built.payload)
    }
    inFlightRef.current = true
    setIsBusy(true)
    setBanner('')
    try {
      await apiRequest(`/transfers/${encodeURIComponent(transfer.id)}/${action}`, { method: 'POST', body })
      onChanged(
        action === 'dispatch'
          ? `${transfer.transferNo} dispatched: stock moved from ${transfer.fromSiteCode} into transit.`
          : `${transfer.transferNo} received: transit cleared and ${transfer.toSiteCode} credited.`,
        'success',
      )
    } catch (caught) {
      const status = caught instanceof ApiError ? caught.status : undefined
      const message = describeTransitionError(
        action,
        status,
        caught instanceof Error ? caught.message : 'Request failed',
      )
      if (isStaleTransition(status)) {
        onChanged(message, 'error')
        return
      }
      // 400/403/422: keep the form state so the user can correct and retry.
      setBanner(message)
    } finally {
      inFlightRef.current = false
      setIsBusy(false)
    }
  }

  return (
    <section aria-label={`Transfer ${transfer.transferNo}`} className="tb-card tb-panel">
      <header className="tb-card-header">
        <h2 className="tb-title">
          {transfer.transferNo} · {transfer.fromSiteCode} → {transfer.toSiteCode}
        </h2>
        <button className="tb-btn" disabled={isBusy} onClick={onClose} type="button">
          Close
        </button>
      </header>

      {!action && (
        <p className="tb-muted tb-pad">This transfer is complete. No further actions are available.</p>
      )}

      {blockers.length > 0 && (
        <div className="tb-alert tb-alert--error" role="alert">
          <strong>This draft can't be dispatched yet:</strong>
          <ul>
            {blockers.map((message) => (
              <li key={message}>{message}</li>
            ))}
          </ul>
        </div>
      )}
      {banner && (
        <div className="tb-alert tb-alert--error" role="alert">
          {banner}
        </div>
      )}

      <table className="tb-table">
        <thead>
          <tr>
            <th scope="col">Item</th>
            <th scope="col">Serial / IMEI</th>
            <th className="right" scope="col">
              Dispatched
            </th>
            {action === 'receive' && <th scope="col">Verify on receipt</th>}
            {transfer.status === 'received' && (
              <th className="right" scope="col">
                Received
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {items.map((item) => {
            const state = lineState(item)
            const serialised = item.isSerialized || Boolean(item.unitId)
            const matched = matchesSerial(item, state.scanned)
            return (
              <tr key={item.transferItemId}>
                <td>
                  {item.brand} {item.modelName}
                  <div className="tb-muted tb-mono">{item.sku}</div>
                  {item.unitStatus && item.unitStatus !== 'AVAILABLE' && item.unitStatus !== 'SEALED' && (
                    <span className="tb-tag tb-tag--warn">{item.unitStatus}</span>
                  )}
                </td>
                <td className="tb-mono">{serialised ? identifierOf(item) : '—'}</td>
                <td className="right tb-mono">{item.dispatchedQty}</td>
                {action === 'receive' && (
                  <td>
                    {serialised ? (
                      <div className="tb-verify">
                        <input
                          aria-label={`Scan serial or IMEI for ${identifierOf(item)}`}
                          className="tb-input tb-mono"
                          disabled={isBusy || state.notReceived}
                          onChange={(event) => patchLine(item, { scanned: event.target.value })}
                          placeholder="Scan to verify"
                          value={state.scanned}
                        />
                        {matched && <span className="tb-tag tb-tag--ok">Verified</span>}
                        <label className="tb-check">
                          <input
                            checked={state.notReceived}
                            disabled={isBusy}
                            onChange={(event) => patchLine(item, { notReceived: event.target.checked })}
                            type="checkbox"
                          />
                          Not received
                        </label>
                      </div>
                    ) : (
                      <input
                        aria-label={`Received quantity for ${item.sku}`}
                        className="tb-input tb-input--num"
                        disabled={isBusy}
                        max={item.dispatchedQty}
                        min={0}
                        onChange={(event) => patchLine(item, { quantity: event.target.value })}
                        type="number"
                        value={state.quantity}
                      />
                    )}
                    {errors[item.transferItemId] && (
                      <div className="tb-field-error" role="alert">
                        {errors[item.transferItemId]}
                      </div>
                    )}
                  </td>
                )}
                {transfer.status === 'received' && (
                  <td className="right tb-mono">{item.receivedQty ?? 0}</td>
                )}
              </tr>
            )
          })}
        </tbody>
      </table>

      {action === 'receive' && (
        <label className="tb-note">
          <span className="tb-eyebrow">Manager note (required if anything is short)</span>
          <textarea
            className="tb-input"
            disabled={isBusy}
            onChange={(event) => setManagerNote(event.target.value)}
            rows={2}
            value={managerNote}
          />
        </label>
      )}

      {action && (
        <footer className="tb-footer">
          <p className="tb-muted">
            {action === 'dispatch'
              ? 'Dispatch moves these units out of available stock at the source and into IN_TRANSIT.'
              : 'Receive clears IN_TRANSIT and credits the destination default location.'}
          </p>
          <button
            className="tb-btn tb-btn--primary"
            disabled={isBusy || blockers.length > 0}
            onClick={() => void run()}
            type="button"
          >
            {isBusy ? (action === 'dispatch' ? 'Dispatching…' : 'Receiving…') : action === 'dispatch' ? 'Dispatch' : 'Receive'}
          </button>
        </footer>
      )}
    </section>
  )
}
