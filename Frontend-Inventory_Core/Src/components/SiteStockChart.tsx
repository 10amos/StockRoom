import './SiteStockChart.css'

export interface SiteStockValue {
  code: string
  units: number
}

export interface LiveSiteStockPayload {
  sites: readonly {
    site_code: string
    sellable_qty: number
    demo_qty?: number
    faulty_qty?: number
  }[]
}

interface SiteStockChartProps {
  values?: readonly SiteStockValue[]
  liveStockPayload?: LiveSiteStockPayload
  sourceLabel?: string
  isLoading?: boolean
  error?: string
}

const REFERENCE_VALUES: readonly SiteStockValue[] = [
  { code: 'CS', units: 291824 },
  { code: 'MH', units: 50421 },
  { code: 'AL', units: 49862 },
  { code: 'KN2', units: 48770 },
  { code: 'GN', units: 47933 },
  { code: 'KN1', units: 47550 },
  { code: 'AM', units: 47248 },
  { code: 'HZ', units: 46777 },
  { code: 'IN', units: 46403 },
]

const SITE_NAMES: Record<string, string> = {
  CS: 'Central Store',
  MH: 'Mahanagar',
  AL: 'Alambagh',
  KN2: 'Kanpur 2',
  GN: 'Gomti Nagar',
  KN1: 'Kanpur 1',
  AM: 'Aminabad',
  HZ: 'Hazratganj',
  IN: 'Indira Nagar',
}

const NUMBER_FORMAT = new Intl.NumberFormat('en-US')
const PERCENT_FORMAT = new Intl.NumberFormat('en-US', {
  maximumFractionDigits: 1,
  minimumFractionDigits: 1,
})

export default function SiteStockChart({
  values,
  liveStockPayload,
  sourceLabel,
  isLoading = false,
  error = '',
}: SiteStockChartProps) {
  const liveValues = liveStockPayload?.sites.map((site) => ({
    code: site.site_code,
    units: site.sellable_qty + (site.demo_qty ?? 0) + (site.faulty_qty ?? 0),
  }))
  const data = values ?? liveValues ?? REFERENCE_VALUES
  const chartSourceLabel =
    sourceLabel ??
    (liveStockPayload
      ? 'Live stock payload'
      : 'ZD_STOCK_EXPORT_19NOV.xlsx · reference distribution')
  const totalsByCode = new Map(
    data.map(({ code, units }) => [code.toUpperCase().replace(/^Q_/, ''), units]),
  )
  const totalUnits = [...totalsByCode.values()].reduce(
    (sum, units) => sum + units,
    0,
  )

  return (
    <section
      aria-label="Site stock distribution"
      className="site-stock-card import-card"
    >
      <div className="import-card-header">
        <div>
          <h2>Site Stock Distribution</h2>
          <p className="import-card-hint">
            {isLoading ? 'Loading batch distribution…' : chartSourceLabel}
          </p>
        </div>
        <div className="site-stock-total">
          <span>Total units</span>
          <strong>
            {isLoading || error ? '—' : NUMBER_FORMAT.format(totalUnits)}
          </strong>
        </div>
      </div>

      {error && (
        <div className="inline-alert error" role="alert">
          {error}
        </div>
      )}

      {isLoading ? (
        <p className="panel-status">Aggregating site quantities from batch rows…</p>
      ) : (
        !error && (
          <div className="site-stock-table-wrap">
            <table className="site-stock-table">
              <thead>
                <tr>
                  <th scope="col">Site</th>
                  <th scope="col">Share of total</th>
                  <th className="site-stock-number" scope="col">
                    Units
                  </th>
                  <th className="site-stock-number" scope="col">
                    Share
                  </th>
                </tr>
              </thead>
              <tbody>
                {REFERENCE_VALUES.map(({ code }) => {
                  const units = totalsByCode.get(code) ?? 0
                  const share = totalUnits > 0 ? (units / totalUnits) * 100 : 0

                  return (
                    <tr key={code}>
                      <th scope="row">
                        <span className="site-stock-code">{code}</span>
                        <span className="site-stock-name">{SITE_NAMES[code]}</span>
                      </th>
                      <td>
                        <div
                          aria-label={`${PERCENT_FORMAT.format(share)} percent`}
                          className="site-stock-track"
                          role="img"
                        >
                          <span
                            className={
                              code === 'CS'
                                ? 'site-stock-bar central'
                                : 'site-stock-bar'
                            }
                            style={{ width: `${share}%` }}
                          />
                        </div>
                      </td>
                      <td className="site-stock-number">
                        {NUMBER_FORMAT.format(units)}
                      </td>
                      <td className="site-stock-number site-stock-share">
                        {PERCENT_FORMAT.format(share)}%
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )
      )}
    </section>
  )
}
