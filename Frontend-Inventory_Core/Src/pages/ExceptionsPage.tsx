import { useCallback, useEffect, useState } from 'react'
import type { FormEvent, KeyboardEvent } from 'react'
import { ApiError, apiRequest } from '../api/client'
import { useAuth } from '../auth/useAuth'
import { useRealtime, useRealtimeEvent } from '../realtime/SocketProvider'
import { useStockChanges } from '../realtime/useStockChanges'
import UnitHistoryDrawer from '../components/UnitHistoryDrawer'
import {
  UNIT_STATUS_LABELS,
  formatTimestamp,
  formatUnitLocation,
} from '../types/inventory'
import type {
  MatchedUnit,
  ProductSearchResponse,
  UnitStatus,
} from '../types/inventory'
import './ExceptionsPage.css'

type ConsoleTab = 'demo' | 'service'

interface ServiceCentreUnit {
  unitId: string
  productId: string
  imeiPrimary: string | null
  imeiSecondary: string | null
  serialNumber: string | null
  sku: string
  brand: string
  modelName: string
  variantSpec: string | null
  siteCode: string | null
  siteName: string | null
  serviceCentreName: string
  jobSheetNumber: string
  serviceSince: string
  daysOutstanding: number
}

interface ServiceCentreResponse {
  items: ServiceCentreUnit[]
  turnaroundThresholdDays: number
}

interface ServiceNote {
  unitName: string
  identifier: string
  serviceCentreName: string
  jobSheetNumber: string
  originSite: string
  dispatchedAt: string
}

interface UnitActionTarget {
  unitId: string
  status: UnitStatus
  name: string
}

const DEMO_ROLES = ['ADMINISTRATOR', 'STORE_MANAGER']
const SERVICE_ACTION_ROLES = [
  'ADMINISTRATOR',
  'CENTRAL_STORE',
  'SERVICE_RETURNS',
  'STORE_MANAGER',
]
const REPLACEMENT_ROLES = ['ADMINISTRATOR', 'CENTRAL_STORE', 'SERVICE_RETURNS']

function getIdentifier(unit: MatchedUnit | ServiceCentreUnit): string {
  const primary = 'imei_primary' in unit ? unit.imei_primary : unit.imeiPrimary
  const secondary = 'imei_secondary' in unit ? unit.imei_secondary : unit.imeiSecondary
  const serial = 'serial_number' in unit ? unit.serial_number : unit.serialNumber
  return primary ||
    serial ||
    secondary ||
    '—'
}

function formatActionError(error: unknown): string {
  if (error instanceof ApiError && error.status === 403) {
    return `Permission denied: ${error.message}`
  }
  if (error instanceof ApiError && error.status === 409) {
    return `Unit status conflict: ${error.message}`
  }
  return error instanceof Error ? error.message : 'The unit action failed.'
}

export default function ExceptionsPage() {
  const { user } = useAuth()
  const { notify } = useRealtime()
  const [activeTab, setActiveTab] = useState<ConsoleTab>('demo')
  const [searchValue, setSearchValue] = useState('')
  const [matchedUnits, setMatchedUnits] = useState<MatchedUnit[]>([])
  const [productCount, setProductCount] = useState(0)
  const [searchedValue, setSearchedValue] = useState('')
  const [searchError, setSearchError] = useState('')
  const [isSearching, setIsSearching] = useState(false)
  const [actionError, setActionError] = useState('')
  const [actionNotice, setActionNotice] = useState('')
  const [busyUnitId, setBusyUnitId] = useState('')
  const [activeUnitId, setActiveUnitId] = useState('')
  const [historyUnitId, setHistoryUnitId] = useState<string | null>(null)
  const [historyRefreshKey, setHistoryRefreshKey] = useState(0)

  const [conversionUnitId, setConversionUnitId] = useState('')
  const [conversionReason, setConversionReason] = useState('')
  const [serviceCentreName, setServiceCentreName] = useState('')
  const [jobSheetNumber, setJobSheetNumber] = useState('')
  const [replacementImeiPrimary, setReplacementImeiPrimary] = useState('')
  const [replacementImeiSecondary, setReplacementImeiSecondary] = useState('')
  const [replacementSerialNumber, setReplacementSerialNumber] = useState('')

  const [serviceUnits, setServiceUnits] = useState<ServiceCentreUnit[]>([])
  const [turnaroundThresholdDays, setTurnaroundThresholdDays] = useState(14)
  const [serviceListError, setServiceListError] = useState('')
  const [isLoadingServiceList, setIsLoadingServiceList] = useState(true)
  const [serviceNote, setServiceNote] = useState<ServiceNote | null>(null)

  const role = user?.role
  const canDemo = role !== undefined && DEMO_ROLES.includes(role)
  const canService = role !== undefined && SERVICE_ACTION_ROLES.includes(role)
  const canRecordReplacement =
    role !== undefined && REPLACEMENT_ROLES.includes(role)

  const selectedSearchUnit = matchedUnits.find(
    (unit) => unit.unit_id === activeUnitId,
  )
  const selectedServiceUnit = serviceUnits.find(
    (unit) => unit.unitId === activeUnitId,
  )
  const activeUnit: UnitActionTarget | null = selectedSearchUnit
    ? {
        unitId: selectedSearchUnit.unit_id,
        status: selectedSearchUnit.status,
        name: `${selectedSearchUnit.brand} ${selectedSearchUnit.model_name}`,
      }
    : selectedServiceUnit
      ? {
          unitId: selectedServiceUnit.unitId,
          status: 'AT_SERVICE_CENTRE',
          name: `${selectedServiceUnit.brand} ${selectedServiceUnit.modelName}`,
        }
      : null

  const loadServiceUnits = useCallback(async () => {
    setIsLoadingServiceList(true)
    setServiceListError('')
    try {
      const response = await apiRequest<ServiceCentreResponse>(
        '/units/service-centre',
      )
      setServiceUnits(response.items)
      setTurnaroundThresholdDays(response.turnaroundThresholdDays)
    } catch (error) {
      setServiceListError(
        error instanceof Error
          ? error.message
          : 'Unable to load service-centre units.',
      )
    } finally {
      setIsLoadingServiceList(false)
    }
  }, [])

  useEffect(() => {
    let active = true
    apiRequest<ServiceCentreResponse>('/units/service-centre')
      .then((response) => {
        if (!active) return
        setServiceUnits(response.items)
        setTurnaroundThresholdDays(response.turnaroundThresholdDays)
        setServiceListError('')
      })
      .catch((error: unknown) => {
        if (!active) return
        setServiceListError(
          error instanceof Error
            ? error.message
            : 'Unable to load service-centre units.',
        )
      })
      .finally(() => {
        if (active) setIsLoadingServiceList(false)
      })

    return () => {
      active = false
    }
  }, [])

  useRealtimeEvent('unit:status_changed', (payload) => {
    void loadServiceUnits()
    if (searchedValue) {
      void apiRequest<ProductSearchResponse>(
        `/products?search=${encodeURIComponent(searchedValue)}`,
      )
        .then((response) => {
          setMatchedUnits(response.matchedUnits ?? [])
          setProductCount(response.items.length)
        })
        .catch(() => {})
    }
    notify('Unit status changed', `Status: ${payload.status}`)
  })

  useStockChanges((payload) => {
    void loadServiceUnits()
    notify(
      'Stock updated',
      payload.referenceNo
        ? `${payload.source.replace(/_/g, ' ')} · ${payload.referenceNo}`
        : payload.source.replace(/_/g, ' '),
    )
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

  const runSearch = useCallback(async (value: string) => {
    const query = value.trim()
    if (!query) {
      setSearchError('Scan or enter an IMEI, serial number, or last five digits.')
      return
    }

    setIsSearching(true)
    setSearchError('')
    setActionError('')
    setActionNotice('')
    try {
      const response = await apiRequest<ProductSearchResponse>(
        `/products?search=${encodeURIComponent(query)}`,
      )
      setMatchedUnits(response.matchedUnits ?? [])
      setProductCount(response.items.length)
      setSearchedValue(query)
      setActiveUnitId('')
      setConversionUnitId('')
    } catch (error) {
      setMatchedUnits([])
      setProductCount(0)
      setSearchedValue(query)
      setSearchError(
        error instanceof Error ? error.message : 'Unable to search units.',
      )
    } finally {
      setIsSearching(false)
    }
  }, [])

  const orderedServiceUnits = serviceUnits

  function refreshHistory() {
    setHistoryRefreshKey((current) => current + 1)
  }

  async function handleSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    await runSearch(searchValue)
  }

  function handleScannerKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== 'Enter') return
    event.preventDefault()
    void runSearch(searchValue)
  }

  async function performUnitAction(
    unitId: string,
    action: 'mark-demo' | 'mark-faulty',
  ) {
    setBusyUnitId(unitId)
    setActionError('')
    setActionNotice('')
    try {
      const response = await apiRequest<{ unitId: string; status: string }>(
        `/units/${encodeURIComponent(unitId)}/${action}`,
        { method: 'POST' },
      )
      setActionNotice(
        action === 'mark-demo'
          ? 'Unit marked DEMO. It is excluded from sellable stock and cannot be sold as new.'
          : `Unit status updated to ${response.status}.`,
      )
      refreshHistory()
      await runSearch(searchValue)
      if (action === 'mark-faulty') await loadServiceUnits()
    } catch (error) {
      setActionError(formatActionError(error))
    } finally {
      setBusyUnitId('')
    }
  }

  async function handleConvertToOpenBox(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!conversionUnitId || conversionReason.trim().length < 3) return
    setBusyUnitId(conversionUnitId)
    setActionError('')
    setActionNotice('')
    try {
      await apiRequest<{ unitId: string; status: string }>(
        `/units/${encodeURIComponent(conversionUnitId)}/convert-open-box`,
        {
          method: 'POST',
          body: JSON.stringify({ reason: conversionReason.trim() }),
        },
      )
      setActionNotice('Demo unit converted to OPEN_BOX.')
      refreshHistory()
      setConversionUnitId('')
      setConversionReason('')
      await runSearch(searchValue)
    } catch (error) {
      setActionError(formatActionError(error))
    } finally {
      setBusyUnitId('')
    }
  }

  async function handleSendToService(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!activeUnit) return
    setBusyUnitId(activeUnit.unitId)
    setActionError('')
    setActionNotice('')
    try {
      await apiRequest<{ unitId: string; status: string }>(
        `/units/${encodeURIComponent(activeUnit.unitId)}/send-to-service-centre`,
        {
          method: 'POST',
          body: JSON.stringify({ serviceCentreName, jobSheetNumber }),
        },
      )
      const foundUnit = selectedSearchUnit
      setServiceNote({
        unitName: activeUnit.name,
        identifier: foundUnit
          ? getIdentifier(foundUnit)
          : selectedServiceUnit
            ? getIdentifier(selectedServiceUnit)
            : '—',
        serviceCentreName,
        jobSheetNumber,
        originSite: foundUnit
          ? formatUnitLocation(
              foundUnit.status,
              foundUnit.site_code,
              foundUnit.site_name,
            )
          : 'Store site',
        dispatchedAt: new Date().toLocaleString(),
      })
      setActionNotice('FAULTY unit dispatched to the service centre.')
      refreshHistory()
      setServiceCentreName('')
      setJobSheetNumber('')
      await runSearch(searchValue)
      await loadServiceUnits()
    } catch (error) {
      setActionError(formatActionError(error))
    } finally {
      setBusyUnitId('')
    }
  }

  async function handleBrandReplacement(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!activeUnit) return
    setBusyUnitId(activeUnit.unitId)
    setActionError('')
    setActionNotice('')
    try {
      const response = await apiRequest<{
        originalUnitId: string
        originalStatus: string
        replacementUnitId: string
        replacementStatus: string
      }>(
        `/units/${encodeURIComponent(activeUnit.unitId)}/brand-replacement`,
        {
          method: 'POST',
          body: JSON.stringify({
            ...(replacementImeiPrimary.trim()
              ? { imeiPrimary: replacementImeiPrimary.trim() }
              : {}),
            ...(replacementImeiSecondary.trim()
              ? { imeiSecondary: replacementImeiSecondary.trim() }
              : {}),
            ...(replacementSerialNumber.trim()
              ? { serialNumber: replacementSerialNumber.trim() }
              : {}),
          }),
        },
      )
      setActionNotice(
        `Original unit closed as ${response.originalStatus}. Replacement unit ${response.replacementUnitId} recorded as ${response.replacementStatus}.`,
      )
      refreshHistory()
      setActiveUnitId('')
      setReplacementImeiPrimary('')
      setReplacementImeiSecondary('')
      setReplacementSerialNumber('')
      await runSearch(searchValue)
      await loadServiceUnits()
    } catch (error) {
      setActionError(formatActionError(error))
    } finally {
      setBusyUnitId('')
    }
  }

  function getActionForUnit(unit: MatchedUnit) {
    if (unit.status === 'SEALED' && canDemo) {
      return (
        <button
          className="exception-action-button"
          disabled={busyUnitId === unit.unit_id}
          onClick={() => void performUnitAction(unit.unit_id, 'mark-demo')}
          type="button"
        >
          Mark as Demo
        </button>
      )
    }
    if (unit.status === 'DEMO' && role === 'ADMINISTRATOR') {
      return (
        <button
          className="exception-action-button secondary"
          onClick={() => {
            setConversionUnitId(
              conversionUnitId === unit.unit_id ? '' : unit.unit_id,
            )
            setConversionReason('')
          }}
          type="button"
        >
          Convert to Open Box
        </button>
      )
    }
    return null
  }

  function handlePrintServiceNote() {
    if (serviceNote) window.print()
  }

  return (
    <section className="exceptions-page">
      <header className="exceptions-heading">
        <div>
          <p className="eyebrow">Unit exceptions</p>
          <h1>Demo &amp; Faulty / Service Centre Console</h1>
          <p className="exceptions-subtitle">
            {user?.companyCode} · Manage demo inventory and service exceptions
          </p>
        </div>
      </header>

      <div className="exceptions-tabs" role="tablist" aria-label="Exception workflows">
        <button
          aria-selected={activeTab === 'demo'}
          className={activeTab === 'demo' ? 'exceptions-tab active' : 'exceptions-tab'}
          onClick={() => setActiveTab('demo')}
          role="tab"
          type="button"
        >
          Demo Units
        </button>
        <button
          aria-selected={activeTab === 'service'}
          className={activeTab === 'service' ? 'exceptions-tab active' : 'exceptions-tab'}
          onClick={() => setActiveTab('service')}
          role="tab"
          type="button"
        >
          Faulty &amp; Service Centre
        </button>
      </div>

      {actionError && (
        <div className="exception-banner error" role="alert">
          {actionError}
        </div>
      )}
      {actionNotice && (
        <div className="exception-banner success" role="status">
          {actionNotice}
        </div>
      )}

      {activeTab === 'demo' ? (
        <section className="exception-panel">
          <div className="exception-panel-heading">
            <div>
              <p className="step-label">Demo inventory</p>
              <h2>Find and manage serialized units</h2>
            </div>
          </div>
          <form className="exception-search" onSubmit={handleSearch}>
            <label className="exception-field">
              <span>Scan IMEI / serial or enter last 5 digits</span>
              <input
                autoComplete="off"
                autoFocus
                onChange={(event) => setSearchValue(event.target.value)}
                onKeyDown={handleScannerKeyDown}
                placeholder="Scan unit identifier and press Enter"
                type="search"
                value={searchValue}
              />
            </label>
            <button className="exception-primary-button" disabled={isSearching} type="submit">
              {isSearching ? 'Searching…' : 'Search'}
            </button>
          </form>

          {searchError && (
            <div className="exception-banner error" role="alert">
              {searchError}
            </div>
          )}
          {searchedValue && (
            <div className="search-results-heading">
              <h3>Serialized unit matches</h3>
              <span>{matchedUnits.length} units · {productCount} products</span>
            </div>
          )}
          {searchedValue && matchedUnits.length === 0 && (
            <p className="exception-empty">
              No serialized units found for <strong>{searchedValue}</strong>.
            </p>
          )}
          <div className="exception-unit-list">
            {matchedUnits.map((unit) => (
              <article className="exception-unit-card" key={unit.unit_id}>
                <div className="exception-unit-info">
                  <div className="exception-unit-title">
                    <strong>{unit.brand} {unit.model_name}</strong>
                    <span className="sku-tag mono">{unit.sku}</span>
                  </div>
                  <div className="exception-identifiers mono">
                    {unit.imei_primary && <span>IMEI: {unit.imei_primary}</span>}
                    {unit.imei_secondary && <span>IMEI 2: {unit.imei_secondary}</span>}
                    {unit.serial_number && <span>Serial: {unit.serial_number}</span>}
                  </div>
                  <div className="exception-unit-meta">
                    <span className={`badge status-${unit.status.toLowerCase()}`}>
                      {UNIT_STATUS_LABELS[unit.status]}
                    </span>
                    <span>{formatUnitLocation(unit.status, unit.site_code, unit.site_name)}</span>
                  </div>
                </div>
                <div className="exception-unit-actions">
                  {getActionForUnit(unit)}
                  <button
                    className="history-button"
                    onClick={() => setHistoryUnitId(unit.unit_id)}
                    type="button"
                  >
                    Unit history
                  </button>
                </div>
                {conversionUnitId === unit.unit_id && (
                  <form
                    className="exception-inline-form"
                    onSubmit={handleConvertToOpenBox}
                  >
                    <label className="exception-field">
                      <span>Reason for converting demo to open box</span>
                      <input
                        minLength={3}
                        onChange={(event) => setConversionReason(event.target.value)}
                        placeholder="Explain why this unit is being converted"
                        required
                        value={conversionReason}
                      />
                    </label>
                    <button
                      className="exception-primary-button"
                      disabled={busyUnitId === unit.unit_id}
                      type="submit"
                    >
                      {busyUnitId === unit.unit_id ? 'Saving…' : 'Confirm conversion'}
                    </button>
                    <button
                      className="history-button"
                      onClick={() => setConversionUnitId('')}
                      type="button"
                    >
                      Cancel
                    </button>
                  </form>
                )}
              </article>
            ))}
          </div>
          <aside className="demo-policy-note">
            <strong>Demo stock policy</strong>
            <span>DEMO units are excluded from sellable stock and blocked from being sold as new.</span>
          </aside>
        </section>
      ) : (
        <div className="service-workspace">
          <section className="exception-panel">
            <div className="exception-panel-heading">
              <div>
                <p className="step-label">Faulty &amp; service workflow</p>
                <h2>Find a unit to manage</h2>
              </div>
            </div>
            <form className="exception-search" onSubmit={handleSearch}>
              <label className="exception-field">
                <span>Scan IMEI / serial or enter last 5 digits</span>
                <input
                  autoComplete="off"
                  onChange={(event) => setSearchValue(event.target.value)}
                  onKeyDown={handleScannerKeyDown}
                  placeholder="Scan a unit and press Enter"
                  type="search"
                  value={searchValue}
                />
              </label>
              <button className="exception-primary-button" disabled={isSearching} type="submit">
                {isSearching ? 'Searching…' : 'Search'}
              </button>
            </form>
            {searchError && (
              <div className="exception-banner error" role="alert">
                {searchError}
              </div>
            )}
            {searchedValue && (
              <div className="exception-unit-list">
                {matchedUnits.map((unit) => (
                  <article className="exception-unit-card" key={unit.unit_id}>
                    <div className="exception-unit-info">
                      <div className="exception-unit-title">
                        <strong>{unit.brand} {unit.model_name}</strong>
                        <span className="sku-tag mono">{unit.sku}</span>
                      </div>
                      <div className="exception-identifiers mono">
                        {unit.imei_primary && <span>IMEI: {unit.imei_primary}</span>}
                        {unit.serial_number && <span>Serial: {unit.serial_number}</span>}
                      </div>
                      <div className="exception-unit-meta">
                        <span className={`badge status-${unit.status.toLowerCase()}`}>
                          {UNIT_STATUS_LABELS[unit.status]}
                        </span>
                        <span>{formatUnitLocation(unit.status, unit.site_code, unit.site_name)}</span>
                      </div>
                    </div>
                    <button
                      className={
                        activeUnitId === unit.unit_id
                          ? 'exception-action-button selected'
                          : 'exception-action-button secondary'
                      }
                      onClick={() => setActiveUnitId(unit.unit_id)}
                      type="button"
                    >
                      Manage unit
                    </button>
                  </article>
                ))}
                {matchedUnits.length === 0 && (
                  <p className="exception-empty">No serialized units found for {searchedValue}.</p>
                )}
              </div>
            )}

            {activeUnit && (
              <div className="unit-management-panel">
                <div className="management-heading">
                  <div>
                    <p className="step-label">Selected unit</p>
                    <h3>{activeUnit.name}</h3>
                  </div>
                  <span className={`badge status-${activeUnit.status.toLowerCase()}`}>
                    {UNIT_STATUS_LABELS[activeUnit.status]}
                  </span>
                </div>

                {['SEALED', 'OPEN_BOX', 'DEMO'].includes(activeUnit.status) &&
                  canService && (
                    <div className="management-action">
                      <p>Mark this unit as FAULTY before sending it for service.</p>
                      <button
                        className="exception-primary-button"
                        disabled={busyUnitId === activeUnit.unitId}
                        onClick={() => void performUnitAction(activeUnit.unitId, 'mark-faulty')}
                        type="button"
                      >
                        {busyUnitId === activeUnit.unitId ? 'Updating…' : 'Mark as Faulty'}
                      </button>
                    </div>
                  )}

                {activeUnit.status === 'FAULTY' && canService && (
                  <form className="service-action-form" onSubmit={handleSendToService}>
                    <label className="exception-field">
                      <span>Service centre name</span>
                      <input
                        onChange={(event) => setServiceCentreName(event.target.value)}
                        required
                        value={serviceCentreName}
                      />
                    </label>
                    <label className="exception-field">
                      <span>Job sheet / RMA number</span>
                      <input
                        onChange={(event) => setJobSheetNumber(event.target.value)}
                        required
                        value={jobSheetNumber}
                      />
                    </label>
                    <button
                      className="exception-primary-button"
                      disabled={busyUnitId === activeUnit.unitId}
                      type="submit"
                    >
                      {busyUnitId === activeUnit.unitId ? 'Dispatching…' : 'Dispatch to Service Centre'}
                    </button>
                  </form>
                )}

                {activeUnit.status === 'AT_SERVICE_CENTRE' && canRecordReplacement && (
                  <form className="replacement-form" onSubmit={handleBrandReplacement}>
                    <p>Record the brand replacement. Enter at least one replacement IMEI or serial.</p>
                    <div>
                      <label className="exception-field">
                        <span>Replacement IMEI (primary)</span>
                        <input
                          onChange={(event) => setReplacementImeiPrimary(event.target.value)}
                          value={replacementImeiPrimary}
                        />
                      </label>
                      <label className="exception-field">
                        <span>Replacement IMEI (secondary)</span>
                        <input
                          onChange={(event) => setReplacementImeiSecondary(event.target.value)}
                          value={replacementImeiSecondary}
                        />
                      </label>
                      <label className="exception-field">
                        <span>Replacement serial number</span>
                        <input
                          onChange={(event) => setReplacementSerialNumber(event.target.value)}
                          value={replacementSerialNumber}
                        />
                      </label>
                    </div>
                    <button
                      className="exception-primary-button"
                      disabled={
                        busyUnitId === activeUnit.unitId ||
                        !replacementImeiPrimary.trim() &&
                          !replacementImeiSecondary.trim() &&
                          !replacementSerialNumber.trim()
                      }
                      type="submit"
                    >
                      {busyUnitId === activeUnit.unitId
                        ? 'Recording…'
                        : 'Record Brand Replacement'}
                    </button>
                  </form>
                )}
              </div>
            )}
          </section>

          <section className="exception-panel aging-panel">
            <div className="exception-panel-heading">
              <div>
                <p className="step-label">Service-centre register</p>
                <h2>Units currently out for service</h2>
              </div>
              <div className="aging-tools">
                <span className="threshold-chip">
                  Alert after {turnaroundThresholdDays} days
                </span>
                <button
                  className="history-button"
                  disabled={isLoadingServiceList}
                  onClick={() => void loadServiceUnits()}
                  type="button"
                >
                  Refresh
                </button>
              </div>
            </div>
            {serviceListError && (
              <div className="exception-banner error" role="alert">
                {serviceListError}
              </div>
            )}
            {isLoadingServiceList ? (
              <p className="exception-empty">Loading service-centre register…</p>
            ) : orderedServiceUnits.length === 0 ? (
              <p className="exception-empty">No units are currently at a service centre.</p>
            ) : (
              <div className="aging-table-wrap">
                <table className="aging-table">
                  <thead>
                    <tr>
                      <th scope="col">Unit</th>
                      <th scope="col">Service centre / RMA</th>
                      <th scope="col">Sent</th>
                      <th scope="col">Outstanding</th>
                      <th scope="col"><span className="visually-hidden">Actions</span></th>
                    </tr>
                  </thead>
                  <tbody>
                    {orderedServiceUnits.map((unit) => {
                      const overdue = unit.daysOutstanding >= turnaroundThresholdDays
                      return (
                        <tr className={overdue ? 'overdue-row' : ''} key={unit.unitId}>
                          <td>
                            <strong>{unit.brand} {unit.modelName}</strong>
                            <span>{unit.sku} · {getIdentifier(unit)}</span>
                          </td>
                          <td>
                            <strong>{unit.serviceCentreName}</strong>
                            <span>Job sheet / RMA: {unit.jobSheetNumber}</span>
                          </td>
                          <td>
                            <strong>{formatTimestamp(unit.serviceSince)}</strong>
                            <span>{unit.siteCode || 'Origin site'} · {unit.siteName || ''}</span>
                          </td>
                          <td>
                            <span className={overdue ? 'days-outstanding overdue' : 'days-outstanding'}>
                              {unit.daysOutstanding} days
                            </span>
                            {overdue && <span className="overdue-label">Turnaround exceeded</span>}
                          </td>
                          <td>
                            {canRecordReplacement && (
                              <button
                                className="history-button"
                                onClick={() => {
                                  setActiveUnitId(unit.unitId)
                                  setReplacementImeiPrimary('')
                                  setReplacementImeiSecondary('')
                                  setReplacementSerialNumber('')
                                }}
                                type="button"
                              >
                                Record replacement
                              </button>
                            )}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {serviceNote && (
            <section className="service-note-actions">
              <div>
                <strong>Service dispatch note ready</strong>
                <span>{serviceNote.unitName} · {serviceNote.jobSheetNumber}</span>
              </div>
              <button
                className="exception-primary-button"
                onClick={handlePrintServiceNote}
                type="button"
              >
                Print A4 Dispatch Note
              </button>
            </section>
          )}
        </div>
      )}

      {serviceNote && (
        <article className="print-service-note" aria-hidden="true">
          <header>
            <strong>StockRoom</strong>
            <span>ZENMARK DIGITAL</span>
          </header>
          <h1>SERVICE CENTRE DISPATCH NOTE</h1>
          <div className="print-service-meta">
            <p><strong>Dispatch date:</strong> {serviceNote.dispatchedAt}</p>
            <p><strong>Job sheet / RMA:</strong> {serviceNote.jobSheetNumber}</p>
            <p><strong>Service centre:</strong> {serviceNote.serviceCentreName}</p>
            <p><strong>Origin site:</strong> {serviceNote.originSite}</p>
          </div>
          <table>
            <thead>
              <tr><th>Unit</th><th>IMEI / Serial</th><th>Condition</th></tr>
            </thead>
            <tbody>
              <tr>
                <td>{serviceNote.unitName}</td>
                <td>{serviceNote.identifier}</td>
                <td>FAULTY - dispatched for service</td>
              </tr>
            </tbody>
          </table>
          <footer>
            <div>Dispatched by: __________________________</div>
            <div>Received at service centre: ______________</div>
            <div>Signature / date: ________________________</div>
          </footer>
        </article>
      )}

      <UnitHistoryDrawer
        onClose={() => setHistoryUnitId(null)}
        refreshKey={historyRefreshKey}
        unitId={historyUnitId}
      />
    </section>
  )
}
