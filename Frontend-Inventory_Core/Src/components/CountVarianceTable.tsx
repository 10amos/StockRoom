import type { CountLineDetail } from '../pages/stockCount'
import { formatVariance, lineHasVariance } from '../pages/stockCount'

interface CountVarianceTableProps {
  lines: CountLineDetail[]
  submitted: boolean
}

function SerialTags({
  serials,
  tone,
  label,
}: {
  serials: string[]
  tone: 'missing' | 'unexpected'
  label: string
}) {
  if (serials.length === 0) return null
  return (
    <div className="sc-tag-group">
      <span className="sc-eyebrow">
        {label} ({serials.length})
      </span>
      <ul className="sc-tag-list">
        {serials.map((serial) => (
          <li className={`sc-tag sc-tag--${tone}`} key={serial}>
            {serial}
          </li>
        ))}
      </ul>
    </div>
  )
}

export default function CountVarianceTable({ lines, submitted }: CountVarianceTableProps) {
  return (
    <div className="sc-table-wrap">
      <table className="sc-table">
        <thead>
          <tr>
            <th scope="col">Product</th>
            <th className="right" scope="col">
              System expected
            </th>
            <th className="right" scope="col">
              Physically counted
            </th>
            <th className="right" scope="col">
              Variance
            </th>
            <th scope="col">Serial / IMEI differences</th>
          </tr>
        </thead>
        <tbody>
          {lines.map((line) => {
            const differs = submitted && lineHasVariance(line)
            const variance = line.variance
            return (
              <tr className={differs ? 'sc-row--variance' : undefined} key={line.id}>
                <td>
                  <strong>{line.productName}</strong>
                  <div className="sc-mono sc-muted">{line.sku}</div>
                  {line.adjustmentReason && (
                    <div className="sc-muted">
                      Reason: {line.adjustmentReason}
                      {line.reasonNote ? ` — ${line.reasonNote}` : ''}
                    </div>
                  )}
                </td>
                <td className="right sc-mono">
                  {line.expectedQuantity === null ? 'Set on submit' : line.expectedQuantity}
                </td>
                <td className="right sc-mono">{line.countedQuantity}</td>
                <td
                  className={`right sc-mono ${
                    variance ? (variance < 0 ? 'sc-variance--neg' : 'sc-variance--pos') : ''
                  }`}
                >
                  {formatVariance(variance)}
                </td>
                <td>
                  {!line.isSerialized && <span className="sc-muted">Quantity-tracked</span>}
                  {line.isSerialized && !submitted && (
                    <span className="sc-muted">
                      {line.countedSerials.length} scanned; compared on submit
                    </span>
                  )}
                  {line.isSerialized && submitted && !differs && (
                    <span className="sc-muted">All serials match</span>
                  )}
                  <SerialTags label="Missing" serials={line.missingSerials} tone="missing" />
                  <SerialTags
                    label="Unexpected"
                    serials={line.unexpectedSerials}
                    tone="unexpected"
                  />
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
