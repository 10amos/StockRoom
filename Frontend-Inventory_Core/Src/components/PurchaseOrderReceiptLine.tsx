import { emptyReceiptLine } from '../pages/purchaseOrderReceive'
import type { PurchaseOrderLine, ReceiptLineDraft } from '../pages/purchaseOrderReceive'

interface Props {
  line: PurchaseOrderLine
  draft?: ReceiptLineDraft
  errors: string[]
  disabled: boolean
  onChange: (draft: ReceiptLineDraft) => void
}

export default function PurchaseOrderReceiptLine({ line, draft = emptyReceiptLine, errors, disabled, onChange }: Props) {
  const remaining = line.orderedQuantity - line.receivedQuantity
  const locked = disabled || remaining <= 0
  return (
    <tr>
      <th scope="row">
        <strong>{line.brand} {line.modelName}</strong>
        <span className="por-muted">{line.sku}{line.variantSpec ? ` · ${line.variantSpec}` : ''}</span>
      </th>
      <td>{line.orderedQuantity}</td>
      <td>{line.receivedQuantity}</td>
      <td>{remaining}</td>
      <td>
        {remaining <= 0 ? (
          <div className="por-entry">
            <span className="por-muted">Complete</span>
            {(draft.quantity || draft.identifiers) && (
              <>
                <span>Unsubmitted entries remain for this completed line.</span>
                <button type="button" disabled={disabled} onClick={() => onChange(emptyReceiptLine)}>
                  Clear entries
                </button>
              </>
            )}
          </div>
        ) : (
          <div className="por-entry">
            <label>
              <span>Receive quantity</span>
              <input
                type="number" min="1" max={remaining} step="1" value={draft.quantity}
                disabled={locked} aria-invalid={errors.length > 0}
                aria-describedby={errors.length ? `errors-${line.id}` : undefined}
                onChange={(event) => onChange({ ...draft, quantity: event.target.value })}
              />
            </label>
            {line.isSerialized && (
              <>
                <label>
                  <span>Default identifier type</span>
                  <select value={draft.identifierType} disabled={locked}
                    onChange={(event) => onChange({
                      ...draft,
                      identifierType: event.target.value === 'imeiPrimary' ? 'imeiPrimary' : 'serialNumber',
                    })}>
                    <option value="serialNumber">Serial number</option>
                    <option value="imeiPrimary">Primary IMEI</option>
                  </select>
                </label>
                <label>
                  <span>Serials / IMEIs</span>
                  <textarea rows={3} value={draft.identifiers} disabled={locked}
                    placeholder={'Paste one identifier per line'}
                    aria-invalid={errors.length > 0}
                    aria-describedby={errors.length ? `errors-${line.id}` : undefined}
                    onChange={(event) => onChange({ ...draft, identifiers: event.target.value })} />
                </label>
                <small>One per line. Use IMEI: or SN: to override the selected type.</small>
              </>
            )}
            {errors.length > 0 && (
              <ul className="por-errors" id={`errors-${line.id}`}>
                {errors.map((error) => <li key={error}>{error}</li>)}
              </ul>
            )}
          </div>
        )}
      </td>
    </tr>
  )
}
