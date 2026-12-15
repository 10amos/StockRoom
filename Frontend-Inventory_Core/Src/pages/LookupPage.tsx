import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { apiRequest } from '../api/client'
import { useAuth } from '../auth/useAuth'
import type { UserRole } from '../auth/permissions'
import { useRealtime, useRealtimeEvent } from '../realtime/SocketProvider'
import { useStockChanges } from '../realtime/useStockChanges'
import UnitHistoryDrawer from '../components/UnitHistoryDrawer'
import MovementHistoryTable from '../components/MovementHistoryTable'
import { useSite } from '../sites/useSite'
import {
  UNIT_STATUS_LABELS,
  formatTimestamp,
  formatUnitLocation,
} from '../types/inventory'
import type {
  MatchedUnit,
  ProductItem,
  ProductSearchResponse,
  SaleType,
  StockBreakdownResponse,
  UnitHistoryEvent,
  UnitHistoryResponse,
  UnitStatus,
} from '../types/inventory'
import './LookupPage.css'

const SELL_ROLES: readonly UserRole[] = [
  'ADMINISTRATOR',
  'STORE_MANAGER',
  'STORE_STAFF',
]
const DEMO_ROLES: readonly UserRole[] = ['ADMINISTRATOR', 'STORE_MANAGER']
const FAULTY_ROLES: readonly UserRole[] = [
  'ADMINISTRATOR',
  'CENTRAL_STORE',
  'STORE_MANAGER',
  'SERVICE_RETURNS',
]

type StatusFilter =
  | 'ALL'
  | 'SEALED'
  | 'DEMO'
  | 'OPEN_BOX'
  | 'IN_TRANSIT'
  | 'FAULTY'
  | 'SOLD'

type SortKey = 'imei' | 'product' | 'site' | null

type ActiveUnitForm =
  | { type: 'sell'; unitId: string }
  | { type: 'open-box'; unitId: string }
  | null

const FILTER_OPTIONS: readonly { key: StatusFilter; label: string }[] = [
  { key: 'ALL', label: 'All' },
  { key: 'SEALED', label: 'Sealed' },
  { key: 'DEMO', label: 'Demo' },
  { key: 'OPEN_BOX', label: 'Open-Box' },
  { key: 'IN_TRANSIT', label: 'In-Transit' },
  { key: 'FAULTY', label: 'Faulty' },
  { key: 'SOLD', label: 'Sold' },
]

function getBadgeTone(status: UnitStatus): string {
  switch (status) {
    case 'SEALED':
      return 'success'
    case 'IN_TRANSIT':
    case 'OPEN_BOX':
      return 'warning'
    case 'FAULTY':
    case 'AT_SERVICE_CENTRE':
      return 'error'
    case 'DEMO':
      return 'info'
    default:
      return 'neutral'
  }
}

function getTimelineTone(status: UnitStatus): string {
  switch (status) {
    case 'SEALED':
      return 'success'
    case 'IN_TRANSIT':
    case 'OPEN_BOX':
      return 'warning'
    case 'FAULTY':
    case 'AT_SERVICE_CENTRE':
      return 'error'
    case 'DEMO':
      return 'primary'
    default:
      return 'neutral'
  }
}

function getUnitIdentifier(unit: MatchedUnit): string {
  return unit.imei_primary || unit.serial_number || unit.unit_id
}

function getUnitProductLabel(unit: MatchedUnit): string {
  const parts = [unit.brand, unit.model_name, unit.variant_spec].filter(Boolean)
  return parts.join(' ')
}

function formatCurrency(value: string | number | null): string {
  if (value === null || value === '') return '—'
  const numeric = typeof value === 'number' ? value : Number(value)
  if (Number.isNaN(numeric)) return String(value)
  return `₹${numeric.toLocaleString('en-IN')}`
}

export default function LookupPage() {
  const { user } = useAuth()
  const { selectedSiteId, selectedSite } = useSite()
  const { notify } = useRealtime()
  const scannerInputRef = useRef<HTMLInputElement | null>(null)
  const previousSelectedSiteIdRef = useRef(selectedSiteId)
  const billInputRef = useRef<HTMLInputElement | null>(null)
  const reasonInputRef = useRef<HTMLInputElement | null>(null)
  const toastTimerRef = useRef<number | null>(null)
  const searchRequestRef = useRef(0)
  const stockRequestRef = useRef(0)

  const [query, setQuery] = useState('')
  const [lastSearchQuery, setLastSearchQuery] = useState('')
  const [products, setProducts] = useState<ProductItem[]>([])
  const [matchedUnits, setMatchedUnits] = useState<MatchedUnit[]>([])
  const [isSearching, setIsSearching] = useState(false)
  const [searchError, setSearchError] = useState('')

  const [activeFilter, setActiveFilter] = useState<StatusFilter>('ALL')
  const [sortKey, setSortKey] = useState<SortKey>(null)
  const [sortAsc, setSortAsc] = useState(true)

  const [selectedUnitId, setSelectedUnitId] = useState<string | null>(null)
  const [historyState, setHistoryState] = useState<{
    unitId: string | null
    events: UnitHistoryEvent[]
  }>({ unitId: null, events: [] })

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
  const [busyUnitId, setBusyUnitId] = useState<string | null>(null)
  const [toastMessage, setToastMessage] = useState('')

  const userRole = user?.role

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
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current)
      }
    }
  }, [])

  const focusAndSelectScanner = useCallback(() => {
    window.requestAnimationFrame(() => {
      const input = scannerInputRef.current
      if (!input) return
      input.focus()
      input.select()
    })
  }, [])

  const loadStock = useCallback(async (
    productId: string,
    productHint?: ProductItem | MatchedUnit,
  ) => {
    const requestId = ++stockRequestRef.current
    setSelectedProductId(productId)
    setIsLoadingStock(true)
    setStockError('')

    try {
      const query = new URLSearchParams({ productId })
      if (selectedSiteId) query.set('siteId', selectedSiteId)
      const result = await apiRequest<{ items: Array<{
        siteId: string
        siteCode: string
        siteName: string
        siteType: string
        locationId: string | null
        locationCode: string | null
        locationName: string | null
        stockStatus: string
        quantity: number
        itemCode: string
        sku: string
        variantName: string
        brand: string | null
        modelName: string | null
      }> }>(
        `/ledger/stock-on-hand?${query.toString()}`,
      )
      if (requestId !== stockRequestRef.current) return
      const groups = new Map<string, StockBreakdownResponse['sites'][number]>()
      let inTransit = 0
      for (const row of result.items) {
        const key = `${row.siteId}:${row.locationId ?? 'unassigned'}`
        const current = groups.get(key) ?? {
          site_id: key,
          location_id: row.locationId,
          location_code: row.locationCode,
          location_name: row.locationName,
          site_code: row.siteCode,
          site_name: row.siteName,
          site_type: row.siteType as 'CENTRAL' | 'STORE',
          sellable_qty: 0,
          demo_qty: 0,
          faulty_qty: 0,
        }
        if (row.stockStatus === 'SEALED' || row.stockStatus === 'OPEN_BOX') {
          current.sellable_qty += row.quantity
        } else if (row.stockStatus === 'DEMO') {
          current.demo_qty += row.quantity
        } else if (row.stockStatus === 'FAULTY' || row.stockStatus === 'AT_SERVICE_CENTRE') {
          current.faulty_qty += row.quantity
        } else if (row.stockStatus === 'IN_TRANSIT') {
          inTransit += row.quantity
        }
        groups.set(key, current)
      }
      const firstRow = result.items[0]
      const hintedProduct = productHint
        ? 'product_id' in productHint
          ? {
              id: productHint.product_id,
              sku: productHint.sku,
              brand: productHint.brand,
              category: productHint.category,
              model_name: productHint.model_name,
              variant_spec: productHint.variant_spec,
              is_serialized: productHint.is_serialized,
            }
          : productHint
        : null
      setStockData({
        product: hintedProduct ?? {
          id: productId,
          sku: firstRow?.sku ?? '',
          brand: firstRow?.brand ?? '',
          category: '',
          model_name: firstRow?.modelName ?? '',
          variant_spec: firstRow?.variantName ?? null,
          is_serialized: false,
        },
        sites: [...groups.values()],
        inTransit,
      })
    } catch (err) {
      if (requestId !== stockRequestRef.current) return
      setStockData(null)
      setStockError(
        err instanceof Error ? err.message : 'Unable to load site stock.',
      )
    } finally {
      if (requestId === stockRequestRef.current) setIsLoadingStock(false)
    }
  }, [selectedSiteId])

  const runSearch = useCallback(
    async (
      rawSearch: string,
      options: { reselectScanner?: boolean; preserveProduct?: boolean } = {},
    ) => {
      const requestId = ++searchRequestRef.current
      const trimmed = rawSearch.trim()
      const { reselectScanner = false, preserveProduct = false } = options

      setIsSearching(true)
      setSearchError('')

      try {
        const searchParams = new URLSearchParams()
        if (trimmed) searchParams.set('search', trimmed)
        if (selectedSiteId) searchParams.set('siteId', selectedSiteId)
        const path = `/products?${searchParams.toString()}`
        const result = await apiRequest<ProductSearchResponse>(path)
        if (requestId !== searchRequestRef.current) return
        const nextItems = result.items ?? []
        const nextUnits = result.matchedUnits ?? []

        setProducts(nextItems)
        setMatchedUnits(nextUnits)
        setLastSearchQuery(trimmed)

        if (nextUnits.length > 0) {
          setSelectedUnitId((prev) =>
            prev && nextUnits.some((u) => u.unit_id === prev)
              ? prev
              : nextUnits[0].unit_id,
          )
        } else {
          setSelectedUnitId(null)
        }

        const candidateProductId =
          nextUnits[0]?.product_id ?? nextItems[0]?.id ?? null
        const candidateProduct = nextUnits[0] ?? nextItems[0]

        if ((!preserveProduct || !selectedProductId) && candidateProductId) {
          void loadStock(candidateProductId, candidateProduct)
        } else if (preserveProduct && selectedProductId) {
          void loadStock(selectedProductId)
        } else if (!candidateProductId) {
          ++stockRequestRef.current
          setIsLoadingStock(false)
          setSelectedProductId(null)
          setStockData(null)
        }
      } catch (err) {
        if (requestId !== searchRequestRef.current) return
        setSearchError(
          err instanceof Error ? err.message : 'Product and unit search failed.',
        )
      } finally {
        if (requestId === searchRequestRef.current) setIsSearching(false)
        if (requestId === searchRequestRef.current && reselectScanner) {
          focusAndSelectScanner()
        }
      }
    },
    [focusAndSelectScanner, loadStock, selectedProductId, selectedSiteId],
  )

  useEffect(() => {
    focusAndSelectScanner()

    let cancelled = false
    const requestId = ++searchRequestRef.current
    const searchParams = new URLSearchParams()
    if (selectedSiteId) searchParams.set('siteId', selectedSiteId)
    apiRequest<ProductSearchResponse>(`/products?${searchParams.toString()}`)
      .then((result) => {
        if (cancelled || requestId !== searchRequestRef.current) return
        const nextItems = result.items ?? []
        setProducts(nextItems)
        if (nextItems[0]?.id) {
          void loadStock(nextItems[0].id, nextItems[0])
        }
      })
      .catch((err) => {
        if (cancelled || requestId !== searchRequestRef.current) return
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
    if (previousSelectedSiteIdRef.current === selectedSiteId) return
    previousSelectedSiteIdRef.current = selectedSiteId
    void runSearch(lastSearchQuery, { preserveProduct: true })
  }, [lastSearchQuery, runSearch, selectedSiteId])

  useEffect(() => {
    if (activeForm?.type === 'sell') {
      window.requestAnimationFrame(() => billInputRef.current?.focus())
    } else if (activeForm?.type === 'open-box') {
      window.requestAnimationFrame(() => reasonInputRef.current?.focus())
    }
  }, [activeForm])

  const filteredUnits = useMemo(() => {
    const base = matchedUnits.filter((unit) => {
      if (activeFilter === 'ALL') return true
      if (activeFilter === 'FAULTY') {
        return (
          unit.status === 'FAULTY' || unit.status === 'AT_SERVICE_CENTRE'
        )
      }
      return unit.status === activeFilter
    })

    if (!sortKey) return base

    return [...base].sort((a, b) => {
      let aVal = ''
      let bVal = ''
      if (sortKey === 'imei') {
        aVal = getUnitIdentifier(a)
        bVal = getUnitIdentifier(b)
      } else if (sortKey === 'product') {
        aVal = getUnitProductLabel(a)
        bVal = getUnitProductLabel(b)
      } else if (sortKey === 'site') {
        aVal = formatUnitLocation(a.status, a.site_code, a.site_name)
        bVal = formatUnitLocation(b.status, b.site_code, b.site_name)
      }
      const cmp = aVal.localeCompare(bVal)
      return sortAsc ? cmp : -cmp
    })
  }, [activeFilter, matchedUnits, sortAsc, sortKey])

  const selectedUnit = useMemo(() => {
    if (filteredUnits.length === 0) return null
    return (
      filteredUnits.find((u) => u.unit_id === selectedUnitId) ??
      filteredUnits[0]
    )
  }, [filteredUnits, selectedUnitId])

  useEffect(() => {
    const unitId = selectedUnit?.unit_id
    if (!unitId) return

    let cancelled = false
    apiRequest<UnitHistoryResponse>(
      `/units/${encodeURIComponent(unitId)}/history`,
    )
      .then((res) => {
        if (!cancelled) {
          setHistoryState({ unitId, events: res.history ?? [] })
        }
      })
      .catch(() => {
        if (!cancelled) {
          setHistoryState({ unitId, events: [] })
        }
      })

    return () => {
      cancelled = true
    }
  }, [selectedUnit?.unit_id, historyRefreshKey])

  useStockChanges((payload) => {
    ++stockRequestRef.current
    setIsLoadingStock(false)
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
      payload.transferNo
        ? `${payload.transferNo} (${payload.status})`
        : payload.status,
    )
  })

  useRealtimeEvent('count:escalated', (payload) => {
    notify(
      payload.status === 'APPROVED'
        ? 'Escalated count approved'
        : 'Count escalated',
      payload.scopeLabel
        ? `${payload.scopeLabel} (${payload.status})`
        : payload.status,
    )
  })

  function handleSearchSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setActiveForm(null)
    setActionError('')
    void runSearch(query, { reselectScanner: true })
  }

  function handleClear() {
    setQuery('')
    setActiveFilter('ALL')
    setActiveForm(null)
    setActionError('')
    void runSearch('', { reselectScanner: true })
  }

  function handleSort(key: Exclude<SortKey, null>) {
    if (sortKey === key) {
      setSortAsc((prev) => !prev)
    } else {
      setSortKey(key)
      setSortAsc(true)
    }
  }

  function openSellForm(unit: MatchedUnit) {
    setActionError('')
    setBillNumber('')
    setSaleType(unit.status === 'OPEN_BOX' ? 'OPEN_BOX' : 'NEW')
    setActiveForm({ type: 'sell', unitId: unit.unit_id })
  }

  function openConvertForm(unit: MatchedUnit) {
    setActionError('')
    setOpenBoxReason('')
    setActiveForm({ type: 'open-box', unitId: unit.unit_id })
  }

  async function handleSellSubmit(
    event: FormEvent<HTMLFormElement>,
    unit: MatchedUnit,
  ) {
    event.preventDefault()
    setActionError('')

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
      setHistoryRefreshKey((k) => k + 1)
      showToast(`Unit ${getUnitIdentifier(unit)} marked SOLD (${trimmedBill})`)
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
    setActiveForm(null)
    setBusyUnitId(unit.unit_id)

    try {
      await apiRequest<{ unitId: string; status: string }>(
        `/units/${encodeURIComponent(unit.unit_id)}/mark-demo`,
        { method: 'POST' },
      )
      setHistoryRefreshKey((k) => k + 1)
      showToast(`Unit ${getUnitIdentifier(unit)} updated to DEMO`)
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
      setHistoryRefreshKey((k) => k + 1)
      showToast(`Unit ${getUnitIdentifier(unit)} converted to OPEN_BOX`)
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

  async function handleMarkFaulty(unit: MatchedUnit) {
    setActionError('')
    setActiveForm(null)
    setBusyUnitId(unit.unit_id)

    try {
      await apiRequest<{ unitId: string; status: string }>(
        `/units/${encodeURIComponent(unit.unit_id)}/mark-faulty`,
        { method: 'POST' },
      )
      setHistoryRefreshKey((k) => k + 1)
      showToast(`Unit ${getUnitIdentifier(unit)} flagged FAULTY`)
      await runSearch(lastSearchQuery, {
        reselectScanner: true,
        preserveProduct: true,
      })
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : 'Unable to mark unit as faulty.',
      )
    } finally {
      setBusyUnitId(null)
    }
  }

  function handleCopyIdentifier(identifier: string) {
    if (navigator.clipboard) {
      navigator.clipboard.writeText(identifier).catch(() => {})
    }
    showToast(`Copied IMEI ${identifier}`)
  }

  const canSellRole = Boolean(userRole && SELL_ROLES.includes(userRole))
  const canDemoRole = Boolean(userRole && DEMO_ROLES.includes(userRole))
  const canFaultyRole = Boolean(userRole && FAULTY_ROLES.includes(userRole))
  const isAdmin = userRole === 'ADMINISTRATOR'

  const stockTotals = stockData?.sites.reduce(
    (acc, site) => ({
      sellable: acc.sellable + site.sellable_qty,
      demo: acc.demo + site.demo_qty,
      faulty: acc.faulty + site.faulty_qty,
    }),
    { sellable: 0, demo: 0, faulty: 0 },
  )

  const kpiSellable = stockTotals?.sellable ?? 0
  const kpiTransit = stockData?.inTransit ?? 0
  const kpiDemo = stockTotals?.demo ?? 0
  const kpiFaulty = stockTotals?.faulty ?? 0

  const selectedUnitIdResolved = selectedUnit?.unit_id ?? null
  const unitHistory =
    selectedUnitIdResolved && historyState.unitId === selectedUnitIdResolved
      ? historyState.events
      : []
  const isLoadingHistory = Boolean(
    selectedUnitIdResolved && historyState.unitId !== selectedUnitIdResolved,
  )
  const isSelectedBusy = Boolean(
    selectedUnit && busyUnitId === selectedUnit.unit_id,
  )
  const isSelectedQuarantined = Boolean(selectedUnit?.needs_correction)
  const canSellSelected = Boolean(
    selectedUnit &&
      canSellRole &&
      (selectedUnit.status === 'SEALED' || selectedUnit.status === 'OPEN_BOX') &&
      !isSelectedQuarantined,
  )
  const canDemoSelected = Boolean(
    selectedUnit && canDemoRole && selectedUnit.status === 'SEALED',
  )
  const canOpenBoxSelected = Boolean(
    selectedUnit && isAdmin && selectedUnit.status === 'DEMO',
  )
  const canFaultySelected = Boolean(
    selectedUnit &&
      canFaultyRole &&
      (selectedUnit.status === 'SEALED' ||
        selectedUnit.status === 'OPEN_BOX' ||
        selectedUnit.status === 'DEMO'),
  )

  return (
    <section className="sl-page">
      {/* 1. Top 4-Card KPI Strip */}
      <section aria-label="Inventory Summary" className="sl-kpi-grid">
        <article className="sl-kpi-card sl-kpi-card--sellable">
          <header className="sl-kpi-header">
            <h2 className="sl-kpi-title">Total Sellable</h2>
            <span className="sl-kpi-icon--success" aria-hidden="true">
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
                <path d="M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76Z" />
                <path d="m9 12 2 2 4-4" />
              </svg>
            </span>
          </header>
          <div className="sl-kpi-value-row">
            <span className="sl-kpi-value">
              {kpiSellable.toLocaleString()}
            </span>
            <span className="sl-kpi-unit">units</span>
          </div>
        </article>

        <article className="sl-kpi-card sl-kpi-card--transit">
          <header className="sl-kpi-header">
            <h2 className="sl-kpi-title">In-Transit</h2>
            <span className="sl-kpi-icon--warning" aria-hidden="true">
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
                <path d="M14 18V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v11a1 1 0 0 0 1 1h2" />
                <path d="M15 18H9" />
                <path d="M19 18h2a1 1 0 0 0 1-1v-3.65a1 1 0 0 0-.22-.624l-3.48-4.35A1 1 0 0 0 17.52 8H14" />
                <circle cx="17" cy="18" r="2" />
                <circle cx="7" cy="18" r="2" />
              </svg>
            </span>
          </header>
          <div className="sl-kpi-value-row">
            <span className="sl-kpi-value">{kpiTransit.toLocaleString()}</span>
            <span className="sl-kpi-unit">units</span>
          </div>
        </article>

        <article className="sl-kpi-card sl-kpi-card--demo">
          <header className="sl-kpi-header">
            <h2 className="sl-kpi-title">Demo Units</h2>
            <span className="sl-kpi-icon--info" aria-hidden="true">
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
                <rect width="14" height="20" x="5" y="2" rx="2" ry="2" />
                <path d="M12 18h.01" />
              </svg>
            </span>
          </header>
          <div className="sl-kpi-value-row">
            <span className="sl-kpi-value">{kpiDemo.toLocaleString()}</span>
            <span className="sl-kpi-unit">units</span>
          </div>
        </article>

        <article className="sl-kpi-card sl-kpi-card--faulty">
          <header className="sl-kpi-header">
            <h2 className="sl-kpi-title">Faulty / Service Centre</h2>
            <span className="sl-kpi-icon--error" aria-hidden="true">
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
                <circle cx="12" cy="12" r="10" />
                <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
              </svg>
            </span>
          </header>
          <div className="sl-kpi-value-row">
            <span className="sl-kpi-value">{kpiFaulty.toLocaleString()}</span>
            <span className="sl-kpi-unit">units</span>
          </div>
        </article>
      </section>

      {/* 2. Hero Scanner & Filter Bar */}
      <section
        aria-label="Scanner and Status Filters"
        className="sl-scanner-panel"
      >
        <form className="sl-scanner-form" onSubmit={handleSearchSubmit}>
          <label className="sl-scanner-input-wrap" htmlFor="scanner-search-input">
            <span className="sr-only">
              Scan IMEI, Serial Number, Last 5 Digits, or Item Code
            </span>
            <span className="sl-scanner-icon" aria-hidden="true">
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
                <path d="M3 7V5a2 2 0 0 1 2-2h2" />
                <path d="M17 3h2a2 2 0 0 1 2 2v2" />
                <path d="M21 17v2a2 2 0 0 1-2 2h-2" />
                <path d="M7 21H5a2 2 0 0 1-2-2v-2" />
                <rect width="5" height="5" x="7" y="7" rx="1" />
                <rect width="5" height="5" x="12" y="12" rx="1" />
              </svg>
            </span>
            <input
              autoComplete="off"
              autoFocus
              className="sl-scanner-input"
              id="scanner-search-input"
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Scan IMEI, Serial Number, Last 5 Digits, or Item Code..."
              ref={scannerInputRef}
              spellCheck={false}
              type="search"
              value={query}
            />
          </label>
          <button
            className="sl-btn-primary"
            disabled={isSearching}
            type="submit"
          >
            {isSearching ? 'Scanning…' : 'Lookup'}
          </button>
          {(query || lastSearchQuery) && (
            <button
              className="sl-btn-ghost"
              onClick={handleClear}
              type="button"
            >
              Clear
            </button>
          )}
        </form>

        <div className="sl-filter-row">
          <div
            aria-label="Filter units by status"
            className="sl-filter-pills"
            role="group"
          >
            {FILTER_OPTIONS.map((opt) => (
              <button
                className={
                  activeFilter === opt.key
                    ? 'sl-filter-pill sl-filter-pill--active'
                    : 'sl-filter-pill'
                }
                key={opt.key}
                onClick={() => setActiveFilter(opt.key)}
                type="button"
              >
                {opt.label}
              </button>
            ))}
          </div>
          <span className="sl-results-count">
            {lastSearchQuery
              ? `Showing ${filteredUnits.length} matched units · ${products.length} products`
              : `Showing ${products.length} catalog products`}
          </span>
        </div>
      </section>

      {searchError && (
        <div className="sl-alert sl-alert--error" role="alert">
          {searchError}
        </div>
      )}

      {/* 3. Master-Detail Split View (67% Left / 33% Right) */}
      <section
        aria-label="Unit Lookup Results and Inspector"
        className="sl-split-view"
      >
        <div className="sl-left-column">
          {/* Matched Serialized Units Table */}
          {lastSearchQuery && (
            <div className="sl-table-card">
              <div className="sl-table-header-bar">
                <div>
                  <h2 className="sl-table-heading">
                    Matched Serialized Units ({filteredUnits.length})
                  </h2>
                  {lastSearchQuery.length === 5 && (
                    <p className="sl-table-subheading">
                      Showing exact and 5-digit suffix matches for{' '}
                      <span className="sl-mono">{lastSearchQuery}</span>
                    </p>
                  )}
                </div>
              </div>

              {filteredUnits.length === 0 ? (
                <div className="sl-empty-state">
                  No serialized units matched{' '}
                  <span className="sl-mono">{lastSearchQuery}</span>
                  {activeFilter !== 'ALL' ? ` under ${activeFilter}` : ''}.
                </div>
              ) : (
                <table className="sl-table">
                  <thead>
                    <tr>
                      <th scope="col">
                        <button
                          className="sl-sort-btn"
                          onClick={() => handleSort('imei')}
                          type="button"
                        >
                          <span>IMEI / Serial</span>
                        </button>
                      </th>
                      <th scope="col">
                        <button
                          className="sl-sort-btn"
                          onClick={() => handleSort('product')}
                          type="button"
                        >
                          <span>Product &amp; Variant</span>
                        </button>
                      </th>
                      <th scope="col">Item Code</th>
                      <th scope="col">
                        <button
                          className="sl-sort-btn"
                          onClick={() => handleSort('site')}
                          type="button"
                        >
                          <span>Current Site</span>
                        </button>
                      </th>
                      <th scope="col">Status Badge</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredUnits.map((unit) => {
                      const isSelected = unit.unit_id === selectedUnitIdResolved
                      const identifier = getUnitIdentifier(unit)
                      const tone = getBadgeTone(unit.status)

                      return (
                        <tr
                          aria-selected={isSelected}
                          className={
                            isSelected
                              ? 'sl-row-clickable sl-row-selected'
                              : 'sl-row-clickable'
                          }
                          key={unit.unit_id}
                          onClick={() => {
                            setSelectedUnitId(unit.unit_id)
                            setActiveForm(null)
                            setActionError('')
                            void loadStock(unit.product_id)
                          }}
                        >
                          <td className="sl-cell-mono sl-cell-imei">
                            {identifier}
                          </td>
                          <td>{getUnitProductLabel(unit)}</td>
                          <td className="sl-cell-mono sl-cell-muted">
                            {unit.sku}
                          </td>
                          <td>
                            {formatUnitLocation(
                              unit.status,
                              unit.site_code,
                              unit.site_name,
                            )}
                          </td>
                          <td>
                            <span className={`sl-badge sl-badge--${tone}`}>
                              <span
                                aria-hidden="true"
                                className="sl-badge-dot"
                              />
                              <span>{UNIT_STATUS_LABELS[unit.status]}</span>
                            </span>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {/* Site Stock Breakdown for Selected Product */}
          <div className="sl-table-card">
            <div className="sl-table-header-bar">
              <div>
                <h2 className="sl-table-heading">
                  Stock at {selectedSite ? `${selectedSite.code} · ${selectedSite.name}` : 'authorized sites'}
                </h2>
                {stockData && (
                  <p className="sl-table-subheading">
                    {stockData.product.brand} {stockData.product.model_name}
                    {stockData.product.variant_spec
                      ? ` · ${stockData.product.variant_spec}`
                      : ''}{' '}
                    <span className="sl-mono">({stockData.product.sku})</span>
                  </p>
                )}
              </div>
              {stockData && (
                <span className="sl-badge sl-badge--warning">
                  <span aria-hidden="true" className="sl-badge-dot" />
                  <span>In Transit: {stockData.inTransit}</span>
                </span>
              )}
            </div>

            {isLoadingStock && (
              <div className="sl-empty-state">
                Loading site stock breakdown…
              </div>
            )}

            {stockError && (
              <div className="sl-alert sl-alert--error" role="alert">
                {stockError}
              </div>
            )}

            {!isLoadingStock && !stockError && !stockData && (
              <div className="sl-empty-state">
                Select a product below or scan a serialized unit to inspect
                stock across sites.
              </div>
            )}

            {!isLoadingStock && stockData && stockData.sites.length === 0 && (
              <div className="sl-empty-state">
                No stock is currently recorded for this product at the selected site.
              </div>
            )}

            {!isLoadingStock && stockData && stockData.sites.length > 0 && (
              <table className="sl-table">
                <thead>
                  <tr>
                    <th scope="col">Site</th>
                    <th scope="col">Storage location</th>
                    <th scope="col">Type</th>
                    <th className="num" scope="col">
                      Sellable
                    </th>
                    <th className="num" scope="col">
                      Demo
                    </th>
                    <th className="num" scope="col">
                      Faulty
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {stockData.sites.map((site) => (
                    <tr key={site.site_id}>
                      <td>
                        <span className="sl-mono">{site.site_code}</span> ·{' '}
                        {site.site_name}
                      </td>
                      <td>
                        {site.location_code
                          ? `${site.location_code} · ${site.location_name ?? ''}`
                          : 'Unassigned'}
                      </td>
                      <td className="sl-cell-mono sl-cell-muted">
                        {site.site_type}
                      </td>
                      <td className="num">{site.sellable_qty}</td>
                      <td className="num">{site.demo_qty}</td>
                      <td className="num">{site.faulty_qty}</td>
                    </tr>
                  ))}
                </tbody>
                {stockTotals && (
                  <tfoot>
                    <tr>
                      <th colSpan={3}>
                        Total at {selectedSite?.code ?? 'authorized sites'}
                      </th>
                      <th className="num">{stockTotals.sellable}</th>
                      <th className="num">{stockTotals.demo}</th>
                      <th className="num">{stockTotals.faulty}</th>
                    </tr>
                  </tfoot>
                )}
              </table>
            )}
          </div>

          <div className="sl-table-card">
            <div className="sl-table-header-bar">
              <div>
                <h2 className="sl-table-heading">Recent stock movement history</h2>
                <p className="sl-table-subheading">
                  Immutable ledger entries for the selected product and site scope.
                </p>
              </div>
            </div>
            {selectedProductId ? (
              <MovementHistoryTable
                compact
                pageSize={8}
                productId={selectedProductId}
                siteId={selectedSiteId || undefined}
              />
            ) : (
              <div className="sl-empty-state">Select a product to view its movements.</div>
            )}
          </div>

          {/* Catalog Models Table */}
          <div className="sl-table-card">
            <div className="sl-table-header-bar">
              <div>
                <h2 className="sl-table-heading">
                  Product Catalog ({products.length})
                </h2>
                <p className="sl-table-subheading">
                  Click any product row to inspect site-level stock breakdown
                </p>
              </div>
            </div>

            {products.length === 0 ? (
              <div className="sl-empty-state">
                No catalog products matched the current search.
              </div>
            ) : (
              <table className="sl-table">
                <thead>
                  <tr>
                    <th scope="col">Item Code</th>
                    <th scope="col">Product &amp; Variant</th>
                    <th scope="col">Category</th>
                    <th className="num" scope="col">
                      MRP
                    </th>
                    <th scope="col">Tracking</th>
                  </tr>
                </thead>
                <tbody>
                  {products.map((product) => {
                    const isSelected = product.id === selectedProductId
                    return (
                      <tr
                        aria-selected={isSelected}
                        className={
                          isSelected
                            ? 'sl-row-clickable sl-row-selected'
                            : 'sl-row-clickable'
                        }
                        key={product.id}
                        onClick={() => void loadStock(product.id)}
                      >
                        <td className="sl-cell-mono sl-cell-imei">
                          {product.sku}
                        </td>
                        <td>
                          {product.brand} {product.model_name}
                          {product.variant_spec
                            ? ` · ${product.variant_spec}`
                            : ''}
                        </td>
                        <td className="sl-cell-muted">{product.category}</td>
                        <td className="num">{formatCurrency(product.mrp)}</td>
                        <td>
                          <span
                            className={`sl-badge sl-badge--${
                              product.is_serialized ? 'info' : 'neutral'
                            }`}
                          >
                            <span
                              aria-hidden="true"
                              className="sl-badge-dot"
                            />
                            <span>
                              {product.is_serialized
                                ? 'Serialized'
                                : 'Quantity'}
                            </span>
                          </span>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            )}
          </div>
        </div>

        {/* Right (33%): Unit Inspector Card */}
        <aside
          aria-label="Unit Inspector"
          className="sl-inspector-card"
          id="unit-inspector-card"
        >
          {selectedUnit ? (
            <div className="sl-inspector-swap" key={selectedUnit.unit_id}>
              <header className="sl-inspector-header">
                <div>
                  <span className="sl-inspector-eyebrow">Unit Inspector</span>
                  <div className="sl-inspector-imei-row">
                    <h2 className="sl-inspector-imei">
                      {getUnitIdentifier(selectedUnit)}
                    </h2>
                    <button
                      aria-label="Copy IMEI"
                      className="sl-icon-btn"
                      onClick={() =>
                        handleCopyIdentifier(getUnitIdentifier(selectedUnit))
                      }
                      type="button"
                    >
                      <svg
                        aria-hidden="true"
                        width="14"
                        height="14"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <rect
                          width="14"
                          height="14"
                          x="8"
                          y="8"
                          rx="2"
                          ry="2"
                        />
                        <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
                      </svg>
                    </button>
                  </div>
                </div>
                <span
                  className={`sl-badge sl-badge--${getBadgeTone(selectedUnit.status)}`}
                >
                  <span aria-hidden="true" className="sl-badge-dot" />
                  <span>{UNIT_STATUS_LABELS[selectedUnit.status]}</span>
                </span>
              </header>

              <div className="sl-meta-stack">
                <div>
                  <p className="sl-meta-label">Product &amp; Variant</p>
                  <p className="sl-meta-product">
                    {getUnitProductLabel(selectedUnit)}
                  </p>
                </div>

                <div className="sl-meta-grid">
                  <div className="sl-meta-box">
                    <p className="sl-meta-label">Item Code</p>
                    <p className="sl-meta-val-mono">{selectedUnit.sku}</p>
                  </div>
                  <div className="sl-meta-box">
                    <p className="sl-meta-label">Site Location</p>
                    <p className="sl-meta-val-mono">
                      {formatUnitLocation(
                        selectedUnit.status,
                        selectedUnit.site_code,
                        selectedUnit.site_name,
                      )}
                    </p>
                  </div>
                  <div className="sl-meta-box">
                    <p className="sl-meta-label">Condition Grade</p>
                    <p className="sl-meta-val">
                      {UNIT_STATUS_LABELS[selectedUnit.status]}
                    </p>
                  </div>
                  <div className="sl-meta-box">
                    <p className="sl-meta-label">Bill / Verification</p>
                    <p className="sl-meta-val-mono">
                      {selectedUnit.bill_number
                        ? selectedUnit.bill_number
                        : isSelectedQuarantined
                          ? 'Needs Correction'
                          : 'Verified'}
                    </p>
                  </div>
                </div>
              </div>

              {actionError && (
                <div className="sl-alert sl-alert--error" role="alert">
                  {actionError}
                </div>
              )}

              <div className="sl-actions-block">
                <button
                  className="sl-btn-action-primary"
                  disabled={!canSellSelected || isSelectedBusy}
                  onClick={() => openSellForm(selectedUnit)}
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
                    <path d="M2 9a3 3 0 0 1 0 6v2a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-2a3 3 0 0 1 0-6V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z" />
                    <path d="M13 5v2" />
                    <path d="M13 17v2" />
                    <path d="M13 11v2" />
                  </svg>
                  <span>Sell Unit</span>
                </button>

                <div className="sl-actions-grid">
                  <button
                    className="sl-btn-action-secondary"
                    disabled={!canDemoSelected || isSelectedBusy}
                    onClick={() => void handleMarkDemo(selectedUnit)}
                    type="button"
                  >
                    Mark Demo
                  </button>

                  <button
                    className="sl-btn-action-secondary"
                    disabled={!canOpenBoxSelected || isSelectedBusy}
                    onClick={() => openConvertForm(selectedUnit)}
                    type="button"
                  >
                    Convert to Open-Box
                  </button>

                  <button
                    className="sl-btn-action-danger"
                    disabled={!canFaultySelected || isSelectedBusy}
                    onClick={() => void handleMarkFaulty(selectedUnit)}
                    type="button"
                  >
                    Mark Faulty
                  </button>

                  <button
                    className="sl-btn-action-secondary"
                    onClick={() => {
                      setDrawerUnitId(selectedUnit.unit_id)
                      showToast(
                        `Opened full history for ${getUnitIdentifier(selectedUnit)}`,
                      )
                    }}
                    type="button"
                  >
                    Full History
                  </button>
                </div>

                {activeForm?.type === 'sell' &&
                  activeForm.unitId === selectedUnit.unit_id && (
                    <form
                      className="sl-inline-form"
                      onSubmit={(e) => void handleSellSubmit(e, selectedUnit)}
                    >
                      <label
                        className="sl-inline-form-label"
                        htmlFor="sell-bill-input"
                      >
                        Retail Bill Number
                      </label>
                      <input
                        className="sl-inline-input"
                        id="sell-bill-input"
                        onChange={(e) => setBillNumber(e.target.value)}
                        placeholder="e.g. INV-2026-0042"
                        ref={billInputRef}
                        type="text"
                        value={billNumber}
                      />
                      <label
                        className="sl-inline-form-label"
                        htmlFor="sell-type-select"
                      >
                        Sale Type
                      </label>
                      <select
                        className="sl-inline-select"
                        id="sell-type-select"
                        onChange={(e) =>
                          setSaleType(e.target.value as SaleType)
                        }
                        value={saleType}
                      >
                        {selectedUnit.status === 'SEALED' && (
                          <option value="NEW">NEW (Sealed)</option>
                        )}
                        <option value="OPEN_BOX">OPEN_BOX</option>
                      </select>
                      <div className="sl-inline-form-actions">
                        <button
                          className="sl-btn-action-primary"
                          disabled={isSelectedBusy}
                          type="submit"
                        >
                          {isSelectedBusy ? 'Saving…' : 'Confirm Sale'}
                        </button>
                        <button
                          className="sl-btn-action-secondary"
                          onClick={() => setActiveForm(null)}
                          type="button"
                        >
                          Cancel
                        </button>
                      </div>
                    </form>
                  )}

                {activeForm?.type === 'open-box' &&
                  activeForm.unitId === selectedUnit.unit_id && (
                    <form
                      className="sl-inline-form"
                      onSubmit={(e) =>
                        void handleConvertOpenBoxSubmit(e, selectedUnit)
                      }
                    >
                      <label
                        className="sl-inline-form-label"
                        htmlFor="openbox-reason-input"
                      >
                        Conversion Reason
                      </label>
                      <input
                        className="sl-inline-input"
                        id="openbox-reason-input"
                        onChange={(e) => setOpenBoxReason(e.target.value)}
                        placeholder="e.g. Display model cleared for sale"
                        ref={reasonInputRef}
                        type="text"
                        value={openBoxReason}
                      />
                      <div className="sl-inline-form-actions">
                        <button
                          className="sl-btn-action-primary"
                          disabled={isSelectedBusy}
                          type="submit"
                        >
                          {isSelectedBusy ? 'Converting…' : 'Confirm Open-Box'}
                        </button>
                        <button
                          className="sl-btn-action-secondary"
                          onClick={() => setActiveForm(null)}
                          type="button"
                        >
                          Cancel
                        </button>
                      </div>
                    </form>
                  )}
              </div>

              {/* Append-Only Movement History Timeline */}
              <div className="sl-timeline-section">
                <div className="sl-timeline-header">
                  <h3 className="sl-timeline-title">Movement History</h3>
                  <span className="sl-timeline-sub">Append-only log</span>
                </div>

                {isLoadingHistory ? (
                  <p className="sl-timeline-sub">Loading unit history…</p>
                ) : unitHistory.length === 0 ? (
                  <p className="sl-timeline-sub">
                    No movement events recorded for this unit yet.
                  </p>
                ) : (
                  <ol className="sl-timeline-list">
                    {unitHistory.map((item) => {
                      const dotTone = getTimelineTone(item.to_status)
                      const label = item.from_status
                        ? `${UNIT_STATUS_LABELS[item.from_status]} → ${UNIT_STATUS_LABELS[item.to_status]}`
                        : `Initialized as ${UNIT_STATUS_LABELS[item.to_status]}`

                      return (
                        <li className="sl-timeline-item" key={item.id}>
                          <span
                            aria-hidden="true"
                            className={`sl-timeline-dot sl-timeline-dot--${dotTone}`}
                          />
                          <p className="sl-timeline-event">
                            {item.reason || label}
                          </p>
                          <p className="sl-timeline-meta">
                            {item.actor_name || 'System'} •{' '}
                            <span className="sl-mono">
                              {formatTimestamp(item.created_at)}
                            </span>
                          </p>
                        </li>
                      )
                    })}
                  </ol>
                )}
              </div>
            </div>
          ) : (
            <div className="sl-empty-state">
              <p className="sl-inspector-eyebrow">Unit Inspector</p>
              <p>
                Scan an IMEI, serial number, or last 5 digits in the scanner bar
                above to inspect unit details, lifecycle actions, and
                append-only movement history.
              </p>
            </div>
          )}
        </aside>
      </section>

      {toastMessage && (
        <div aria-live="polite" className="sl-toast" role="status">
          <span className="sl-toast-icon" aria-hidden="true">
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

      <UnitHistoryDrawer
        onClose={() => setDrawerUnitId(null)}
        refreshKey={historyRefreshKey}
        unitId={drawerUnitId}
      />
    </section>
  )
}
