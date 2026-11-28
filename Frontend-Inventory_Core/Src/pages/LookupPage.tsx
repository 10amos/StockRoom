import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { apiRequest } from '../api/client'
import { useAuth } from '../auth/useAuth'
import type { UserRole } from '../auth/permissions'
import { useRealtime, useRealtimeEvent } from '../realtime/SocketProvider'
import UnitHistoryDrawer from '../components/UnitHistoryDrawer'
import {
  UNIT_STATUS_LABELS,
  formatUnitLocation,
} from '../types/inventory'
import type {
  MatchedUnit,
  ProductItem,
  ProductSearchResponse,
  SaleType,
  StockBreakdownResponse,
} from '../types/inventory'

const SELL_ROLES: readonly UserRole[] = [
  'ADMINISTRATOR',
  'STORE_MANAGER',
  'STORE_STAFF',
]
const DEMO_ROLES: readonly UserRole[] = ['ADMINISTRATOR', 'STORE_MANAGER']

type ActiveUnitForm =
  | { type: 'sell'; unitId: string }
  | { type: 'open-box'; unitId: string }
  | null

function formatCurrency(value: string | number | null): string {
  if (value === null || value === '') return '—'
  const numeric = typeof value === 'number' ? value : Number(value)
  if (Number.isNaN(numeric)) return String(value)
  return `₹${numeric.toLocaleString('en-IN')}`
}

export default function LookupPage() {
  const { user } = useAuth()
  const { notify } = useRealtime()
  const scannerInputRef = useRef<HTMLInputElement | null>(null)
  const billInputRef = useRef<HTMLInputElement | null>(null)
  const reasonInputRef = useRef<HTMLInputElement | null>(null)

  const [query, setQuery] = useState('')
  const [lastSearchQuery, setLastSearchQuery] = useState('')
  const [products, setProducts] = useState<ProductItem[]>([])
  const [matchedUnits, setMatchedUnits] = useState<MatchedUnit[]>([])
  const [isSearching, setIsSearching] = useState(false)
  const [searchError, setSearchError] = useState('')

  const [selectedProductId, setSelectedProductId] = useState<string | null>(null)
  const [stockData, setStockData] = useState<StockBreakdownResponse | null>(null)
  const [isLoadingStock, setIsLoadingStock] = useState(false)
  const [stockError, setStockError] = useState('')

  const [drawerUnitId, setDrawerUnitId] = useState<string | null>(null)
  const [historyRefreshKey, setHistoryRefreshKey] = useState(0)

  const [activeForm, setActiveForm] = useState<ActiveUnitForm>(null)
  const [billNumber, setBillNumber] = useState('')
  const [saleType, setSaleType] = useState<SaleType>('NEW')
  const [openBoxReason, setOpenBoxReason] = useState('')
  const [actionError, setActionError] = useState('')
  const [actionNotice, setActionNotice] = useState('')
  const [busyUnitId, setBusyUnitId] = useState<string | null>(null)

  const userRole = user?.role

  const focusAndSelectScanner = useCallback(() => {
    window.requestAnimationFrame(() => {
      const input = scannerInputRef.current
      if (!input) return
      input.focus()
      input.select()
    })
  }, [])

  const loadStock = useCallback(async (productId: string) => {
    setSelectedProductId(productId)
    setIsLoadingStock(true)
    setStockError('')

    try {
      const result = await apiRequest<StockBreakdownResponse>(
        `/stock?productId=${encodeURIComponent(productId)}`,
      )
      setStockData(result)
    } catch (err) {
      setStockData(null)
      setStockError(
        err instanceof Error ? err.message : 'Unable to load site stock.',
      )
    } finally {
      setIsLoadingStock(false)
    }
  }, [])

  const runSearch = useCallback(
    async (
      rawSearch: string,
      options: { reselectScanner?: boolean; preserveProduct?: boolean } = {},
    ) => {
      const trimmed = rawSearch.trim()
      const { reselectScanner = false, preserveProduct = false } = options

      setIsSearching(true)
      setSearchError('')

      try {
        const path = trimmed
          ? `/products?search=${encodeURIComponent(trimmed)}`
          : '/products'
        const result = await apiRequest<ProductSearchResponse>(path)
        const nextItems = result.items ?? []
        const nextUnits = result.matchedUnits ?? []

        setProducts(nextItems)
        setMatchedUnits(nextUnits)
        setLastSearchQuery(trimmed)

        const candidateProductId =
          nextUnits[0]?.product_id ?? nextItems[0]?.id ?? null

        if (!preserveProduct && candidateProductId) {
          void loadStock(candidateProductId)
        } else if (preserveProduct && selectedProductId) {
          void loadStock(selectedProductId)
        } else if (!candidateProductId) {
          setSelectedProductId(null)
          setStockData(null)
        }
      } catch (err) {
        setSearchError(
          err instanceof Error ? err.message : 'Product and unit search failed.',
        )
      } finally {
        setIsSearching(false)
        if (reselectScanner) {
          focusAndSelectScanner()
        }
      }
    },
    [focusAndSelectScanner, loadStock, selectedProductId],
  )

  useEffect(() => {
    focusAndSelectScanner()

    let cancelled = false
    apiRequest<ProductSearchResponse>('/products')
      .then((result) => {
        if (cancelled) return
        const nextItems = result.items ?? []
        setProducts(nextItems)
        if (nextItems[0]?.id) {
          void loadStock(nextItems[0].id)
        }
      })
      .catch((err) => {
        if (cancelled) return
        setSearchError(
          err instanceof Error ? err.message : 'Product lookup failed.',
        )
      })

    return () => {
      cancelled = true
    }
    // Run once on initial mount to focus scanner and populate model selector.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (activeForm?.type === 'sell') {
      window.requestAnimationFrame(() => billInputRef.current?.focus())
    } else if (activeForm?.type === 'open-box') {
      window.requestAnimationFrame(() => reasonInputRef.current?.focus())
    }
  }, [activeForm])

  useRealtimeEvent('stock:updated', (payload) => {
    void runSearch(lastSearchQuery, {
      reselectScanner: false,
      preserveProduct: true,
    })
    notify(
      'Stock updated',
      payload.referenceNo
        ? `${payload.source.replace(/_/g, ' ')} · ${payload.referenceNo}`
        : payload.source.replace(/_/g, ' '),
    )
  })

  useRealtimeEvent('unit:status_changed', (payload) => {
    void runSearch(lastSearchQuery, {
      reselectScanner: false,
      preserveProduct: true,
    })
    notify('Unit status changed', `Status: ${payload.status}`)
  })

  useRealtimeEvent('transfer:updated', (payload) => {
    notify(
      'Transfer updated',
      payload.transferNo ? `${payload.transferNo} (${payload.status})` : payload.status,
    )
  })

  useRealtimeEvent('count:escalated', (payload) => {
    notify(
      payload.status === 'APPROVED' ? 'Escalated count approved' : 'Count escalated',
      payload.scopeLabel ? `${payload.scopeLabel} (${payload.status})` : payload.status,
    )
  })

  function handleSearchSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setActiveForm(null)
    setActionError('')
    setActionNotice('')
    void runSearch(query, { reselectScanner: true })
  }

  function handleClear() {
    setQuery('')
    setActiveForm(null)
    setActionError('')
    setActionNotice('')
    void runSearch('', { reselectScanner: true })
  }

  function openSellForm(unit: MatchedUnit) {
    setActionError('')
    setActionNotice('')
    setBillNumber('')
    setSaleType(unit.status === 'OPEN_BOX' ? 'OPEN_BOX' : 'NEW')
    setActiveForm({ type: 'sell', unitId: unit.unit_id })
  }

  function openConvertForm(unit: MatchedUnit) {
    setActionError('')
    setActionNotice('')
    setOpenBoxReason('')
    setActiveForm({ type: 'open-box', unitId: unit.unit_id })
  }

  function closeInlineForm() {
    setActiveForm(null)
    setActionError('')
  }

  async function handleSellSubmit(
    event: FormEvent<HTMLFormElement>,
    unit: MatchedUnit,
  ) {
    event.preventDefault()
    setActionError('')
    setActionNotice('')

    const trimmedBill = billNumber.trim()
    if (!trimmedBill) {
      setActionError('Retail bill number is required.')
      billInputRef.current?.focus()
      return
    }
    if (unit.status === 'DEMO') {
      setActionError(
        'Demo units cannot be sold as new. Convert to Open Box first.',
      )
      return
    }
    if (unit.status === 'OPEN_BOX' && saleType === 'NEW') {
      setActionError('Open-box units cannot be sold as NEW.')
      return
    }

    setBusyUnitId(unit.unit_id)
    try {
      await apiRequest<{ unitId: string; status: string; billNumber: string }>(
        `/units/${encodeURIComponent(unit.unit_id)}/sell`,
        {
          method: 'POST',
          body: JSON.stringify({ billNumber: trimmedBill, saleType }),
        },
      )
      setActiveForm(null)
      setBillNumber('')
      setActionNotice(`Unit marked SOLD against bill ${trimmedBill}.`)
      setHistoryRefreshKey((k) => k + 1)
      await runSearch(lastSearchQuery, {
        reselectScanner: true,
        preserveProduct: true,
      })
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : 'Unable to mark unit as sold.',
      )
    } finally {
      setBusyUnitId(null)
    }
  }

  async function handleMarkDemo(unit: MatchedUnit) {
    setActionError('')
    setActionNotice('')
    setActiveForm(null)
    setBusyUnitId(unit.unit_id)

    try {
      await apiRequest<{ unitId: string; status: string }>(
        `/units/${encodeURIComponent(unit.unit_id)}/mark-demo`,
        { method: 'POST' },
      )
      setActionNotice('Unit marked as DEMO.')
      setHistoryRefreshKey((k) => k + 1)
      await runSearch(lastSearchQuery, {
        reselectScanner: true,
        preserveProduct: true,
      })
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : 'Unable to mark unit as demo.',
      )
    } finally {
      setBusyUnitId(null)
    }
  }

  async function handleConvertOpenBoxSubmit(
    event: FormEvent<HTMLFormElement>,
    unit: MatchedUnit,
  ) {
    event.preventDefault()
    setActionError('')
    setActionNotice('')

    const trimmedReason = openBoxReason.trim()
    if (trimmedReason.length < 3) {
      setActionError(
        'Please enter a reason (at least 3 characters) to convert Demo to Open Box.',
      )
      reasonInputRef.current?.focus()
      return
    }

    setBusyUnitId(unit.unit_id)
    try {
      await apiRequest<{ unitId: string; status: string }>(
        `/units/${encodeURIComponent(unit.unit_id)}/convert-open-box`,
        {
          method: 'POST',
          body: JSON.stringify({ reason: trimmedReason }),
        },
      )
      setActiveForm(null)
      setOpenBoxReason('')
      setActionNotice('Demo unit converted to OPEN_BOX.')
      setHistoryRefreshKey((k) => k + 1)
      await runSearch(lastSearchQuery, {
        reselectScanner: true,
        preserveProduct: true,
      })
    } catch (err) {
      setActionError(
        err instanceof Error
          ? err.message
          : 'Unable to convert unit to open box.',
      )
    } finally {
      setBusyUnitId(null)
    }
  }

  const canSellRole = Boolean(userRole && SELL_ROLES.includes(userRole))
  const canDemoRole = Boolean(userRole && DEMO_ROLES.includes(userRole))
  const isAdmin = userRole === 'ADMINISTRATOR'

  const stockTotals = stockData?.sites.reduce(
    (acc, site) => ({
      sellable: acc.sellable + site.sellable_qty,
      demo: acc.demo + site.demo_qty,
      faulty: acc.faulty + site.faulty_qty,
    }),
    { sellable: 0, demo: 0, faulty: 0 },
  )

  return (
    <section className="lookup-page">
      <div className="lookup-topbar">
        <div className="page-heading compact">
          <p className="eyebrow">StockRoom</p>
          <h1>Stock lookup &amp; scanner workbench</h1>
        </div>
      </div>

      <form className="scanner-bar" onSubmit={handleSearchSubmit}>
        <label className="sr-only" htmlFor="scanner-search-input">
          Scan IMEI, serial number, last 5 digits, SKU, or model
        </label>
        <input
          aria-label="Scan IMEI, serial number, last 5 digits, SKU, or model"
          autoComplete="off"
          autoFocus
          className="scanner-input"
          id="scanner-search-input"
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Scan IMEI / serial, enter last 5 digits, or search SKU / model (Enter)…"
          ref={scannerInputRef}
          spellCheck={false}
          type="search"
          value={query}
        />
        <button className="primary-button compact-btn" disabled={isSearching} type="submit">
          {isSearching ? 'Scanning…' : 'Search'}
        </button>
        <button
          className="ghost-button compact-btn"
          onClick={handleClear}
          type="button"
        >
          Clear
        </button>
      </form>

      {searchError && (
        <div className="inline-alert error" role="alert">
          {searchError}
        </div>
      )}

      {actionNotice && (
        <div className="inline-alert success" role="status">
          {actionNotice}
        </div>
      )}

      {lastSearchQuery && (
        <section aria-label="Matched serial and IMEI units" className="panel-card">
          <div className="panel-header-row">
            <div>
              <h2>
                Matched serial / IMEI units{' '}
                <span className="count-pill">{matchedUnits.length}</span>
              </h2>
              {lastSearchQuery.length === 5 && (
                <p className="panel-hint">
                  Showing exact and 5-digit suffix matches for{' '}
                  <span className="mono">{lastSearchQuery}</span>
                </p>
              )}
            </div>
          </div>

          {matchedUnits.length === 0 ? (
            <p className="panel-status">
              No serialized units matched <span className="mono">{lastSearchQuery}</span>.
            </p>
          ) : (
            <div className="unit-list">
              {matchedUnits.map((unit) => {
                const isQuarantined = Boolean(unit.needs_correction)
                const isSellableStatus =
                  unit.status === 'SEALED' || unit.status === 'OPEN_BOX'
                const showSellButton =
                  canSellRole && isSellableStatus && !isQuarantined
                const showDemoButton = canDemoRole && unit.status === 'SEALED'
                const showOpenBoxButton = isAdmin && unit.status === 'DEMO'
                const isSellingThis =
                  activeForm?.type === 'sell' && activeForm.unitId === unit.unit_id
                const isConvertingThis =
                  activeForm?.type === 'open-box' &&
                  activeForm.unitId === unit.unit_id
                const isBusy = busyUnitId === unit.unit_id

                return (
                  <article className="unit-row" key={unit.unit_id}>
                    <div className="unit-row-main">
                      <div className="unit-identity">
                        <div className="unit-title-line">
                          <strong>
                            {unit.brand} {unit.model_name}
                          </strong>
                          {unit.variant_spec && (
                            <span className="muted-sep"> · {unit.variant_spec}</span>
                          )}
                          <span className="sku-tag mono">{unit.sku}</span>
                          {unit.is_discontinued && (
                            <span className="badge badge-warning">
                              Discontinued
                            </span>
                          )}
                        </div>

                        <div className="unit-identifiers mono">
                          {unit.imei_primary && (
                            <span>IMEI 1: {unit.imei_primary}</span>
                          )}
                          {unit.imei_secondary && (
                            <span>IMEI 2: {unit.imei_secondary}</span>
                          )}
                          {unit.serial_number && (
                            <span>SN: {unit.serial_number}</span>
                          )}
                        </div>
                      </div>

                      <div className="unit-state-cluster">
                        <span className={`badge status-${unit.status.toLowerCase()}`}>
                          {UNIT_STATUS_LABELS[unit.status]}
                        </span>
                        {isQuarantined && (
                          <span
                            className="badge badge-warning"
                            title={
                              unit.correction_reason ||
                              'Unit quarantined for IMEI/serial correction'
                            }
                          >
                            Check Fix
                          </span>
                        )}
                        <span className="unit-location">
                          {formatUnitLocation(
                            unit.status,
                            unit.site_code,
                            unit.site_name,
                          )}
                        </span>
                      </div>

                      <div className="unit-actions">
                        <button
                          className="ghost-button compact-btn"
                          onClick={() => setDrawerUnitId(unit.unit_id)}
                          type="button"
                        >
                          History
                        </button>

                        {showSellButton && (
                          <button
                            className="primary-button compact-btn"
                            disabled={isBusy}
                            onClick={() => openSellForm(unit)}
                            type="button"
                          >
                            Mark Sold
                          </button>
                        )}

                        {showDemoButton && (
                          <button
                            className="secondary-button compact-btn"
                            disabled={isBusy}
                            onClick={() => void handleMarkDemo(unit)}
                            type="button"
                          >
                            Demo
                          </button>
                        )}

                        {showOpenBoxButton && (
                          <button
                            className="secondary-button compact-btn"
                            disabled={isBusy}
                            onClick={() => openConvertForm(unit)}
                            type="button"
                          >
                            To Open Box
                          </button>
                        )}
                      </div>
                    </div>

                    {isQuarantined && unit.correction_reason && (
                      <p className="unit-quarantine-note">
                        Correction required: {unit.correction_reason}
                      </p>
                    )}

                    {isSellingThis && (
                      <form
                        className="inline-action-form"
                        onSubmit={(event) => void handleSellSubmit(event, unit)}
                      >
                        <div className="inline-form-fields">
                          <label className="field-group">
                            <span>Retail bill #</span>
                            <input
                              onChange={(event) => setBillNumber(event.target.value)}
                              placeholder="e.g. INV-2026-0419"
                              ref={billInputRef}
                              required
                              type="text"
                              value={billNumber}
                            />
                          </label>

                          <label className="field-group">
                            <span>Sale type</span>
                            <select
                              onChange={(event) =>
                                setSaleType(event.target.value as SaleType)
                              }
                              value={saleType}
                            >
                              <option
                                disabled={unit.status === 'OPEN_BOX'}
                                value="NEW"
                              >
                                NEW
                              </option>
                              <option value="OPEN_BOX">OPEN_BOX</option>
                            </select>
                          </label>

                          <div className="inline-form-buttons">
                            <button
                              className="primary-button compact-btn"
                              disabled={isBusy}
                              type="submit"
                            >
                              {isBusy ? 'Saving…' : 'Confirm sale'}
                            </button>
                            <button
                              className="ghost-button compact-btn"
                              onClick={closeInlineForm}
                              type="button"
                            >
                              Cancel
                            </button>
                          </div>
                        </div>

                        {actionError && (
                          <p className="form-error" role="alert">
                            {actionError}
                          </p>
                        )}
                      </form>
                    )}

                    {isConvertingThis && (
                      <form
                        className="inline-action-form"
                        onSubmit={(event) =>
                          void handleConvertOpenBoxSubmit(event, unit)
                        }
                      >
                        <div className="inline-form-fields">
                          <label className="field-group field-grow">
                            <span>Conversion reason (required)</span>
                            <input
                              onChange={(event) =>
                                setOpenBoxReason(event.target.value)
                              }
                              placeholder="Reason for converting Demo to Open Box"
                              ref={reasonInputRef}
                              required
                              type="text"
                              value={openBoxReason}
                            />
                          </label>

                          <div className="inline-form-buttons">
                            <button
                              className="primary-button compact-btn"
                              disabled={isBusy}
                              type="submit"
                            >
                              {isBusy ? 'Converting…' : 'Confirm Open Box'}
                            </button>
                            <button
                              className="ghost-button compact-btn"
                              onClick={closeInlineForm}
                              type="button"
                            >
                              Cancel
                            </button>
                          </div>
                        </div>

                        {actionError && (
                          <p className="form-error" role="alert">
                            {actionError}
                          </p>
                        )}
                      </form>
                    )}
                  </article>
                )
              })}
            </div>
          )}

          {actionError && !activeForm && (
            <div className="inline-alert error" role="alert">
              {actionError}
            </div>
          )}
        </section>
      )}

      <div className="workbench-columns">
        <section aria-label="Model selector" className="panel-card model-panel">
          <div className="panel-header-row">
            <h2>
              Models <span className="count-pill">{products.length}</span>
            </h2>
          </div>

          {products.length === 0 ? (
            <p className="panel-status">
              {isSearching
                ? 'Searching models…'
                : 'No product models matched this query.'}
            </p>
          ) : (
            <ul className="model-list">
              {products.map((product) => {
                const isSelected = product.id === selectedProductId
                return (
                  <li key={product.id}>
                    <button
                      aria-pressed={isSelected}
                      className={
                        isSelected ? 'model-option selected' : 'model-option'
                      }
                      onClick={() => void loadStock(product.id)}
                      type="button"
                    >
                      <div className="model-option-top">
                        <strong>
                          {product.brand} {product.model_name}
                        </strong>
                        <span className="model-mrp">
                          {formatCurrency(product.mrp)}
                        </span>
                      </div>
                      <div className="model-option-meta">
                        <span className="mono">{product.sku}</span>
                        {product.variant_spec && (
                          <span> · {product.variant_spec}</span>
                        )}
                        <span>
                          {' '}
                          · {product.is_serialized ? 'Serialized' : 'Qty'}
                        </span>
                        {product.is_discontinued && (
                          <span> · Discontinued</span>
                        )}
                      </div>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </section>

        <section
          aria-label="Site stock breakdown"
          className="panel-card stock-panel"
        >
          <div className="panel-header-row">
            <div>
              <h2>Site stock breakdown</h2>
              {stockData && (
                <p className="panel-hint">
                  {stockData.product.brand} {stockData.product.model_name}
                  {stockData.product.variant_spec
                    ? ` · ${stockData.product.variant_spec}`
                    : ''}{' '}
                  <span className="mono">({stockData.product.sku})</span>
                </p>
              )}
            </div>
            {stockData && (
              <div className="transit-pill" title="Units currently in transit">
                In transit: <strong>{stockData.inTransit}</strong>
              </div>
            )}
          </div>

          {isLoadingStock && (
            <p className="panel-status">Loading site stock breakdown…</p>
          )}

          {stockError && (
            <div className="inline-alert error" role="alert">
              {stockError}
            </div>
          )}

          {!isLoadingStock && !stockError && !stockData && (
            <p className="panel-status">
              Select a model on the left or scan a unit to inspect stock across sites.
            </p>
          )}

          {!isLoadingStock && stockData && (
            <div className="stock-table-wrap">
              <table className="stock-table">
                <thead>
                  <tr>
                    <th>Site</th>
                    <th>Type</th>
                    <th className="num">Sellable</th>
                    <th className="num">Demo</th>
                    <th className="num">Faulty</th>
                  </tr>
                </thead>
                <tbody>
                  {stockData.sites.map((site) => (
                    <tr key={site.site_id}>
                      <td>
                        <span className="site-code mono">{site.site_code}</span>{' '}
                        <span>{site.site_name}</span>
                      </td>
                      <td>
                        <span className="site-type-tag">{site.site_type}</span>
                      </td>
                      <td
                        className={
                          site.sellable_qty === 0 ? 'num zero' : 'num strong'
                        }
                      >
                        {site.sellable_qty}
                      </td>
                      <td className={site.demo_qty === 0 ? 'num zero' : 'num'}>
                        {site.demo_qty}
                      </td>
                      <td
                        className={
                          site.faulty_qty === 0 ? 'num zero' : 'num faulty-val'
                        }
                      >
                        {site.faulty_qty}
                      </td>
                    </tr>
                  ))}
                </tbody>
                {stockTotals && (
                  <tfoot>
                    <tr>
                      <th colSpan={2}>Total across sites</th>
                      <th className="num">{stockTotals.sellable}</th>
                      <th className="num">{stockTotals.demo}</th>
                      <th className="num">{stockTotals.faulty}</th>
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
          )}
        </section>
      </div>

      <UnitHistoryDrawer
        onClose={() => setDrawerUnitId(null)}
        refreshKey={historyRefreshKey}
        unitId={drawerUnitId}
      />
    </section>
  )
}
