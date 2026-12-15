import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { ApiError, apiRequest } from '../api/client'
import { useAuth } from '../auth/useAuth'
import { useRealtime, useRealtimeEvent } from '../realtime/SocketProvider'
import { useStockChanges } from '../realtime/useStockChanges'
import './TransfersPage.css'

type TransferTab = 'dispatch' | 'incoming' | 'all'
type TransferStatus = 'draft' | 'dispatched' | 'received'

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

interface LocationOption {
  id: string
  code: string
  name: string
}

interface AvailableUnit {
  unitId: string
  productId: string
  imeiPrimary: string | null
  imeiSecondary: string | null
  serialNumber: string | null
  sku: string
  brand: string
  modelName: string
}

interface QueuedDispatchItem {
  key: string
  productId: string
  unitId?: string
  sourceLocationId?: string | null
  identifier: string
  productLabel: string
  sku: string
  sourceLabel: string
  quantity: number
  isSerialized: boolean
}

interface TransferItem {
  transferItemId: string
  productId: string
  unitId: string | null
  dispatchedQty: number
  receivedQty: number | null
  discrepancyNote: string | null
  sku: string
  brand: string
  modelName: string
  variantSpec: string | null
  isSerialized: boolean
  imeiPrimary: string | null
  imeiSecondary: string | null
  serialNumber: string | null
}

interface TransferDetails {
  transfer: {
    id: string
    transferNo: string
    status: TransferStatus
    vehicleRef: string | null
    fromSiteId: string
    fromSiteCode: string
    fromSiteName: string
    toSiteId: string
    toSiteCode: string
    toSiteName: string
    managerNote: string | null
    stockInTransit: number
  }
  items: TransferItem[]
}

interface TrackedTransfer {
  id: string
  transferNo: string
  route: string
  courier: string
  count: number
  status: TransferStatus
  stockInTransit: number
  time: string
}

interface PrintNote {
  transferNo: string
  fromSite: string
  toSite: string
  vehicleRef: string
  items: Array<{
    label: string
    quantity: number
    identifiers: string
  }>
}

function getIdentifier(unit: AvailableUnit): string {
  return (
    unit.imeiPrimary || unit.serialNumber || unit.imeiSecondary || unit.unitId
  )
}

function formatTransferError(error: unknown, action: 'dispatch' | 'receive') {
  if (error instanceof ApiError) {
    if (error.status === 403) {
      return `Site permission denied: ${error.message}`
    }
    if (error.status === 409) {
      return action === 'receive'
        ? `Transfer conflict: ${error.message}`
        : `Dispatch conflict (concurrent lock, unit status, or insufficient stock): ${error.message}`
    }
    if (error.status === 422) {
      return `Manager note required for a shortfall: ${error.message}`
    }
  }
  return error instanceof Error
    ? error.message
    : 'The transfer request failed.'
}

export default function TransfersPage() {
  const { user } = useAuth()
  const { notify } = useRealtime()
  const scanInputRef = useRef<HTMLInputElement | null>(null)
  const toastTimerRef = useRef<number | null>(null)
  const availableUnitsRequestRef = useRef(0)
  const fromSiteRef = useRef('')

  const [activeTab, setActiveTab] = useState<TransferTab>('dispatch')
  const [sites, setSites] = useState<SiteOption[]>([])
  const [products, setProducts] = useState<ProductOption[]>([])
  const [availableUnits, setAvailableUnits] = useState<AvailableUnit[]>([])
  const [sourceLocations, setSourceLocations] = useState<LocationOption[]>([])
  const [quantityLocation, setQuantityLocation] = useState('')
  const [isLoadingOptions, setIsLoadingOptions] = useState(true)
  const [optionsError, setOptionsError] = useState('')

  const [transferNo, setTransferNo] = useState('')
  const [fromSiteId, setFromSiteId] = useState('')
  const [toSiteId, setToSiteId] = useState('')
  const [vehicleRef, setVehicleRef] = useState('')

  const [scanInput, setScanInput] = useState('')
  const [manualProductId, setManualProductId] = useState('')
  const [manualUnitId, setManualUnitId] = useState('')
  const [manualQty, setManualQty] = useState('1')

  const [queuedItems, setQueuedItems] = useState<QueuedDispatchItem[]>([])
  const [trackedTransfers, setTrackedTransfers] = useState<TrackedTransfer[]>(
    [],
  )
  const [dispatchError, setDispatchError] = useState('')
  const [isSavingDraft, setIsSavingDraft] = useState(false)
  const [dispatchingTransferId, setDispatchingTransferId] = useState('')
  const [transferActionError, setTransferActionError] = useState('')
  const [printNote, setPrintNote] = useState<PrintNote | null>(null)

  const [receiveTransferId, setReceiveTransferId] = useState('')
  const [receiveData, setReceiveData] = useState<TransferDetails | null>(null)
  const [managerNote, setManagerNote] = useState('')
  const [receiveLines, setReceiveLines] = useState<
    Array<{ receivedQty: string; discrepancyNote: string }>
  >([])
  const [receiveError, setReceiveError] = useState('')
  const [receiveNotice, setReceiveNotice] = useState('')
  const [isLoadingTransfer, setIsLoadingTransfer] = useState(false)
  const [isReceiving, setIsReceiving] = useState(false)

  const [toastMessage, setToastMessage] = useState('')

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

  const loadAvailableUnits = useCallback(async (siteId: string) => {
    const requestId = ++availableUnitsRequestRef.current
    if (!siteId) return
    try {
      const response = await apiRequest<{ items: AvailableUnit[] }>(
        `/transfers/available-units?siteId=${encodeURIComponent(siteId)}`,
      )
      if (requestId === availableUnitsRequestRef.current) setAvailableUnits(response.items)
    } catch (error) {
      if (requestId === availableUnitsRequestRef.current) setDispatchError(formatTransferError(error, 'dispatch'))
    }
  }, [])

  const loadTransfers = useCallback(async () => {
    const response = await apiRequest<{ items: Array<{
      id: string
      transferNo: string
      status: TransferStatus
      fromSiteCode: string
      toSiteCode: string
      vehicleRef: string | null
      quantity: number
      stockInTransit: number
      updatedAt: string
    }> }>('/transfers')
    return response.items.map((transfer) => ({
      id: transfer.id,
      transferNo: transfer.transferNo,
      route: `${transfer.fromSiteCode} → ${transfer.toSiteCode}`,
      courier: transfer.vehicleRef || 'Direct Dispatch',
      count: transfer.quantity,
      status: transfer.status,
      stockInTransit: transfer.stockInTransit,
      time: new Date(transfer.updatedAt).toLocaleString(),
    }))
  }, [])

  useEffect(() => {
    let active = true
    void loadTransfers()
      .then((transfers) => {
        if (active) setTrackedTransfers(transfers)
      })
      .catch((error: unknown) => {
        if (active) setDispatchError(formatTransferError(error, 'dispatch'))
      })
    return () => {
      active = false
    }
  }, [loadTransfers])

  useEffect(() => {
    let active = true
    Promise.all([
      apiRequest<{ items: SiteOption[] }>('/transfers/sites'),
      apiRequest<{ items: ProductOption[] }>('/products'),
    ])
      .then(([siteResponse, productResponse]) => {
        if (!active) return
        setSites(siteResponse.items)
        setProducts(productResponse.items)
        setOptionsError('')

        const defaultFrom = siteResponse.items.find(
          (site) =>
            user?.role === 'ADMINISTRATOR' ||
            user?.assignedSiteIds.includes(site.id) === true,
        )
        if (defaultFrom) {
          if (!fromSiteRef.current) {
            fromSiteRef.current = defaultFrom.id
            setFromSiteId(defaultFrom.id)
            void loadAvailableUnits(defaultFrom.id)
          }
          const defaultTo = siteResponse.items.find(
            (site) => site.id !== defaultFrom.id,
          )
          if (defaultTo) setToSiteId((current) => current || defaultTo.id)
        }
      })
      .catch((error: unknown) => {
        if (active) {
          setOptionsError(
            error instanceof Error
              ? error.message
              : 'Unable to load sites and products.',
          )
        }
      })
      .finally(() => {
        if (active) setIsLoadingOptions(false)
      })

    return () => {
      active = false
    }
  }, [loadAvailableUnits, user?.assignedSiteIds, user?.role])

  useEffect(() => {
    let active = true
    if (fromSiteId) {
      void apiRequest<{ items: LocationOption[] }>(
        `/sites/${encodeURIComponent(fromSiteId)}/locations`,
      )
        .then((response) => {
          if (active) setSourceLocations(response.items)
        })
        .catch((error: unknown) => {
          if (active) setDispatchError(formatTransferError(error, 'dispatch'))
        })
    }
    return () => { active = false }
  }, [fromSiteId])

  const fromSite = sites.find((site) => site.id === fromSiteId)
  const toSite = sites.find((site) => site.id === toSiteId)
  const dispatchableSites = useMemo(
    () =>
      sites.filter(
        (site) =>
          user?.role === 'ADMINISTRATOR' ||
          user?.assignedSiteIds.includes(site.id) === true,
      ),
    [sites, user?.assignedSiteIds, user?.role],
  )

  const selectedManualProduct = products.find((p) => p.id === manualProductId)
  const manualAvailableUnits = useMemo(
    () =>
      availableUnits.filter(
        (u) =>
          u.productId === manualProductId &&
          !queuedItems.some((q) => q.unitId === u.unitId),
      ),
    [availableUnits, manualProductId, queuedItems],
  )

  const hasShortfall =
    receiveData?.items.some((item, index) => {
      const receivedQty = Number(receiveLines[index]?.receivedQty)
      return Number.isInteger(receivedQty) && receivedQty < item.dispatchedQty
    }) ?? false

  useRealtimeEvent('transfer:updated', (payload) => {
    void loadTransfers()
      .then(setTrackedTransfers)
      .catch((error: unknown) => {
        setTransferActionError(formatTransferError(error, 'dispatch'))
      })
    if (fromSiteId) {
      void loadAvailableUnits(fromSiteId)
    }
    if (receiveData && receiveData.transfer.id === payload.transferId) {
      void apiRequest<TransferDetails>(
        `/transfers/${encodeURIComponent(payload.transferId)}`,
      )
        .then((details) => setReceiveData(details))
        .catch((error: unknown) => {
          setReceiveError(formatTransferError(error, 'receive'))
        })
    }
    if (payload.transferId) {
      setTrackedTransfers((current) =>
        current.map((t) =>
          t.id === payload.transferId
            ? {
                ...t,
                status: payload.status as TrackedTransfer['status'],
              stockInTransit: payload.status === 'dispatched' ? t.count : 0,
                time: 'Just now',
              }
            : t,
        ),
      )
    }
    notify(
      'Transfer updated',
      payload.transferNo
        ? `${payload.transferNo} (${payload.status})`
        : payload.status,
    )
  })

  useStockChanges((payload) => {
    if (fromSiteId) {
      void loadAvailableUnits(fromSiteId)
    }
    notify(
      'Stock updated',
      payload.referenceNo
        ? `${payload.source.replace(/_/g, ' ')} · ${payload.referenceNo}`
        : payload.source.replace(/_/g, ' '),
    )
  })

  useRealtimeEvent('unit:status_changed', (payload) => {
    if (fromSiteId) {
      void loadAvailableUnits(fromSiteId)
    }
    notify('Unit status changed', `Status: ${payload.status}`)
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

  function handleFromSiteChange(siteId: string) {
    fromSiteRef.current = siteId
    availableUnitsRequestRef.current += 1
    setAvailableUnits([])
    setFromSiteId(siteId)
    setSourceLocations([])
    setQuantityLocation('')
    setQueuedItems([])
    setManualUnitId('')
    void loadAvailableUnits(siteId)
  }

  function handleScanQueue(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setDispatchError('')

    const raw = scanInput.trim()
    if (!raw) return
    if (!fromSiteId) {
      setDispatchError('Select a From Site before scanning units.')
      return
    }

    const needle = raw.toLowerCase()
    const matchedUnit = availableUnits.find((unit) => {
      const id1 = unit.imeiPrimary?.toLowerCase()
      const id2 = unit.imeiSecondary?.toLowerCase()
      const sn = unit.serialNumber?.toLowerCase()
      return (
        id1 === needle ||
        id2 === needle ||
        sn === needle ||
        (needle.length === 5 &&
          (id1?.endsWith(needle) ||
            id2?.endsWith(needle) ||
            sn?.endsWith(needle)))
      )
    })

    if (matchedUnit) {
      if (queuedItems.some((item) => item.unitId === matchedUnit.unitId)) {
        setDispatchError(
          `Unit ${getIdentifier(matchedUnit)} is already in the dispatch queue.`,
        )
        return
      }
      const newItem: QueuedDispatchItem = {
        key: matchedUnit.unitId,
        productId: matchedUnit.productId,
        unitId: matchedUnit.unitId,
        identifier: getIdentifier(matchedUnit),
        productLabel: `${matchedUnit.brand} ${matchedUnit.modelName}`,
        sku: matchedUnit.sku,
        sourceLabel: fromSite ? `${fromSite.code} · Serialized` : 'Serialized',
        quantity: 1,
        isSerialized: true,
      }
      setQueuedItems((prev) => [newItem, ...prev])
      setScanInput('')
      showToast(`Queued ${newItem.identifier} for dispatch`)
      scanInputRef.current?.focus()
      return
    }

    const matchedProduct = products.find(
      (p) => !p.is_serialized && p.sku.toLowerCase() === needle,
    )
    if (matchedProduct) {
      if (!quantityLocation) {
        setDispatchError('Select a quantity source location before scanning a SKU.')
        return
      }
      const sourceLocationId = quantityLocation === 'unassigned' ? null : quantityLocation
      const locationLabel = sourceLocations.find((location) => location.id === sourceLocationId)?.code ?? 'Unassigned'
      const existingIdx = queuedItems.findIndex(
        (item) => !item.isSerialized && item.productId === matchedProduct.id && item.sourceLocationId === sourceLocationId,
      )
      if (existingIdx >= 0) {
        setQueuedItems((prev) =>
          prev.map((item, idx) =>
            idx === existingIdx
              ? { ...item, quantity: item.quantity + 1 }
              : item,
          ),
        )
      } else {
        setQueuedItems((prev) => [
          {
            key: `qty-${matchedProduct.id}-${quantityLocation}`,
            productId: matchedProduct.id,
            sourceLocationId,
            identifier: 'QTY-TRACKED',
            productLabel: `${matchedProduct.brand} ${matchedProduct.model_name}${matchedProduct.variant_spec ? ` · ${matchedProduct.variant_spec}` : ''}`,
            sku: matchedProduct.sku,
            sourceLabel: `${fromSite?.code ?? ''} · ${locationLabel}`,
            quantity: 1,
            isSerialized: false,
          },
          ...prev,
        ])
      }
      setScanInput('')
      showToast(`Queued ${matchedProduct.sku} for dispatch`)
      scanInputRef.current?.focus()
      return
    }

    setDispatchError(
      `No available serialized unit or quantity SKU matched "${raw}" at the selected From Site.`,
    )
  }

  function handleManualQueueAdd() {
    setDispatchError('')
    if (!selectedManualProduct) {
      setDispatchError('Select a product to queue.')
      return
    }
    if (selectedManualProduct.is_serialized) {
      const unit = availableUnits.find((u) => u.unitId === manualUnitId)
      if (!unit) {
        setDispatchError('Select an available serialized unit to queue.')
        return
      }
      setQueuedItems((prev) => [
        {
          key: unit.unitId,
          productId: unit.productId,
          unitId: unit.unitId,
          identifier: getIdentifier(unit),
          productLabel: `${unit.brand} ${unit.modelName}`,
          sku: unit.sku,
          sourceLabel: fromSite ? `${fromSite.code} · Serialized` : 'Serialized',
          quantity: 1,
          isSerialized: true,
        },
        ...prev,
      ])
      setManualUnitId('')
      showToast(`Queued ${getIdentifier(unit)}`)
      return
    }

    if (!fromSiteId || !quantityLocation) {
      setDispatchError('Select a From Site and quantity source location.')
      return
    }
    const qty = Number(manualQty)
    if (!Number.isInteger(qty) || qty < 1) {
      setDispatchError('Quantity must be a positive integer.')
      return
    }

    const sourceLocationId = quantityLocation === 'unassigned' ? null : quantityLocation
    const locationLabel = sourceLocations.find((location) => location.id === sourceLocationId)?.code ?? 'Unassigned'
    setQueuedItems((prev) => [
      {
        key: `qty-${selectedManualProduct.id}-${Date.now()}`,
        productId: selectedManualProduct.id,
        sourceLocationId,
        identifier: 'QTY-TRACKED',
        productLabel: `${selectedManualProduct.brand} ${selectedManualProduct.model_name}`,
        sku: selectedManualProduct.sku,
        sourceLabel: `${fromSite?.code ?? ''} · ${locationLabel}`,
        quantity: qty,
        isSerialized: false,
      },
      ...prev,
    ])
    setManualQty('1')
    showToast(`Queued ${qty} × ${selectedManualProduct.sku}`)
  }

  function handleRemoveQueuedItem(key: string) {
    setQueuedItems((prev) => prev.filter((item) => item.key !== key))
    showToast('Removed item from dispatch queue')
  }

  async function handleSaveDraft() {
    setDispatchError('')
    if (!fromSite || !toSite || fromSite.id === toSite.id) {
      setDispatchError('Select distinct From Site and To Site locations.')
      return
    }
    if (queuedItems.length === 0) {
      setDispatchError('Queue at least one unit or SKU before saving a draft.')
      return
    }

    const effectiveTransferNo =
      transferNo.trim() || `TRF-${String(Date.now()).slice(-6)}`

    setIsSavingDraft(true)
    try {
      const response = await apiRequest<{
        transfer: {
          id: string
          transferNo: string
          status: TransferStatus
          stockInTransit: number
        }
      }>('/transfers', {
        method: 'POST',
        body: JSON.stringify({
          transferNo: effectiveTransferNo,
          fromSiteId,
          toSiteId,
          ...(vehicleRef.trim() ? { vehicleRef: vehicleRef.trim() } : {}),
          items: queuedItems.map((item) => ({
            productId: item.productId,
            ...(item.unitId ? { unitId: item.unitId } : {}),
            ...(!item.isSerialized ? { sourceLocationId: item.sourceLocationId } : {}),
            quantity: item.quantity,
          })),
        }),
      })

      const finalNo = response.transfer.transferNo || effectiveTransferNo
      const totalCount = queuedItems.reduce(
        (sum, item) => sum + item.quantity,
        0,
      )

      const note: PrintNote = {
        transferNo: finalNo,
        fromSite: `${fromSite.code} — ${fromSite.name}`,
        toSite: `${toSite.code} — ${toSite.name}`,
        vehicleRef: vehicleRef.trim() || '—',
        items: queuedItems.map((item) => ({
          label: `${item.sku} · ${item.productLabel}`,
          quantity: item.quantity,
          identifiers: item.identifier,
        })),
      }
      setPrintNote(note)

      setTrackedTransfers((prev) => [
        {
          id: response.transfer.id,
          transferNo: finalNo,
          route: `${fromSite.code} → ${toSite.code}`,
          courier: vehicleRef.trim() || 'Direct Dispatch',
          count: totalCount,
          status: 'draft',
          stockInTransit: 0,
          time: 'Just now',
        },
        ...prev,
      ])

      setQueuedItems([])
      setTransferNo('')
      setVehicleRef('')
      setActiveTab('all')
      showToast(`Saved draft ${finalNo} (${totalCount} units)`)
    } catch (error) {
      setDispatchError(formatTransferError(error, 'dispatch'))
    } finally {
      setIsSavingDraft(false)
    }
  }

  async function handleDispatchTransfer(transferId: string) {
    setTransferActionError('')
    setDispatchingTransferId(transferId)
    try {
      const result = await apiRequest<{
        transfer: { status: TransferStatus; stockInTransit: number }
      }>(`/transfers/${encodeURIComponent(transferId)}/dispatch`, {
        method: 'POST',
      })
      setTrackedTransfers((current) =>
        current.map((transfer) =>
          transfer.id === transferId
            ? {
                ...transfer,
                status: result.transfer.status,
                stockInTransit: result.transfer.stockInTransit,
                time: 'Just now',
              }
            : transfer,
        ),
      )
      if (fromSiteId) void loadAvailableUnits(fromSiteId)
      showToast(`Dispatched transfer (${result.transfer.stockInTransit} units in transit)`)
    } catch (error) {
      setTransferActionError(formatTransferError(error, 'dispatch'))
    } finally {
      setDispatchingTransferId('')
    }
  }

  async function loadTransferById(idOrNo: string) {
    const trimmed = idOrNo.trim()
    if (!trimmed) return

    setReceiveError('')
    setReceiveNotice('')
    setReceiveData(null)
    setIsLoadingTransfer(true)
    try {
      const details = await apiRequest<TransferDetails>(
        `/transfers/${encodeURIComponent(trimmed)}`,
      )
      setReceiveData(details)
      setManagerNote(details.transfer.managerNote ?? '')
      setReceiveLines(
        details.items.map((item) => ({
          receivedQty: String(item.dispatchedQty),
          discrepancyNote: item.discrepancyNote ?? '',
        })),
      )
    } catch (error) {
      setReceiveError(formatTransferError(error, 'receive'))
    } finally {
      setIsLoadingTransfer(false)
    }
  }

  function handleLoadTransferSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void loadTransferById(receiveTransferId)
  }

  function updateReceiveLine(
    index: number,
    patch: Partial<{ receivedQty: string; discrepancyNote: string }>,
  ) {
    setReceiveLines((current) =>
      current.map((line, lineIndex) =>
        lineIndex === index ? { ...line, ...patch } : line,
      ),
    )
  }

  async function handleReceiveSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setReceiveError('')
    setReceiveNotice('')
    if (!receiveData) return
    if (hasShortfall && !managerNote.trim()) {
      setReceiveError(
        'A manager note is required when any line has a shortfall.',
      )
      return
    }

    setIsReceiving(true)
    try {
      const result = await apiRequest<{
        transferId: string
        status: TransferStatus
        stockInTransit: number
      }>(
        `/transfers/${encodeURIComponent(receiveData.transfer.id)}/receive`,
        {
          method: 'POST',
          body: JSON.stringify({
            ...(managerNote.trim()
              ? { managerNote: managerNote.trim() }
              : {}),
            items: receiveData.items.map((item, index) => ({
              transferItemId: item.transferItemId,
              receivedQty: Number(receiveLines[index]?.receivedQty),
              ...(receiveLines[index]?.discrepancyNote.trim()
                ? {
                    discrepancyNote:
                      receiveLines[index].discrepancyNote.trim(),
                  }
                : {}),
            })),
          }),
        },
      )
      setReceiveNotice(
        `Transfer ${receiveData.transfer.transferNo} received successfully (${result.status}).`,
      )
      setReceiveData((current) =>
        current
          ? {
              ...current,
              transfer: {
                ...current.transfer,
                status: result.status,
                stockInTransit: result.stockInTransit,
              },
            }
          : current,
      )
      setTrackedTransfers((prev) =>
        prev.map((t) =>
          t.id === receiveData.transfer.id
            ? {
                ...t,
                status: result.status,
                stockInTransit: result.stockInTransit,
                time: 'Just now',
              }
            : t,
        ),
      )
      showToast(`Received ${receiveData.transfer.transferNo} (${result.status})`)
    } catch (error) {
      setReceiveError(formatTransferError(error, 'receive'))
    } finally {
      setIsReceiving(false)
    }
  }

  const activeInTransit = trackedTransfers.filter(
    (t) => t.status === 'dispatched',
  )
  const totalQueuedUnits = queuedItems.reduce(
    (sum, item) => sum + item.quantity,
    0,
  )

  return (
    <section className="tr-page">
      <Link to="/transfers/board">View transfers &amp; stock in transit →</Link>
      {/* Page Title & Top Sub-Tabs */}
      <header className="tr-header">
        <div>
          <h1 className="tr-title">Inter-Site Stock Transfers</h1>
          <p className="tr-subtitle">
            {user?.companyCode} · Dispatch serialized inventory between Central
            Store and Zenmark retail locations.
          </p>
        </div>

        <div aria-label="Transfers Views" className="tr-tabs" role="tablist">
          <button
            aria-selected={activeTab === 'dispatch'}
            className={
              activeTab === 'dispatch' ? 'tr-tab tr-tab--active' : 'tr-tab'
            }
            onClick={() => setActiveTab('dispatch')}
            role="tab"
            type="button"
          >
            Create Dispatch
          </button>

          <button
            aria-selected={activeTab === 'incoming'}
            className={
              activeTab === 'incoming' ? 'tr-tab tr-tab--active' : 'tr-tab'
            }
            onClick={() => setActiveTab('incoming')}
            role="tab"
            type="button"
          >
            <span>Incoming to My Site</span>
            <span className="tr-tab-badge">{activeInTransit.length}</span>
          </button>

          <button
            aria-selected={activeTab === 'all'}
            className={activeTab === 'all' ? 'tr-tab tr-tab--active' : 'tr-tab'}
            onClick={() => setActiveTab('all')}
            role="tab"
            type="button"
          >
            All Transfers
          </button>
        </div>
      </header>

      {optionsError && (
        <div className="tr-alert tr-alert--error" role="alert">
          {optionsError}
        </div>
      )}

      {/* Tab Panel 1: Create Dispatch */}
      {activeTab === 'dispatch' && (
        <div className="tr-dispatch-grid" role="tabpanel">
          {/* Left Column: Create Dispatch Form & Queue Table */}
          <section aria-label="Create Stock Dispatch" className="tr-card">
            <header className="tr-card-header">
              <div className="tr-card-title-row">
                <span aria-hidden="true" className="tr-icon-primary">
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
                <h2 className="tr-card-title">Create Dispatch</h2>
              </div>
              <span className="tr-mono tr-cell-muted">
                Challan #{transferNo.trim() || 'AUTO'} • DRAFT
              </span>
            </header>

            {/* Route & Courier Fields */}
            <div className="tr-route-grid">
              <label className="tr-field">
                <span className="tr-label">From Site</span>
                <select
                  className="tr-select"
                  disabled={isLoadingOptions}
                  onChange={(e) => handleFromSiteChange(e.target.value)}
                  value={fromSiteId}
                >
                  <option value="">Select source…</option>
                  {dispatchableSites.map((site) => (
                    <option key={site.id} value={site.id}>
                      {site.name} [{site.code}]
                    </option>
                  ))}
                </select>
              </label>

              <label className="tr-field">
                <span className="tr-label">To Site</span>
                <select
                  className="tr-select"
                  disabled={isLoadingOptions}
                  onChange={(e) => setToSiteId(e.target.value)}
                  value={toSiteId}
                >
                  <option value="">Select destination…</option>
                  {sites
                    .filter((site) => site.id !== fromSiteId)
                    .map((site) => (
                      <option key={site.id} value={site.id}>
                        {site.name} [{site.code}]
                      </option>
                    ))}
                </select>
              </label>

              <label className="tr-field">
                <span className="tr-label">Challan / Transfer No.</span>
                <input
                  className="tr-input tr-input--mono"
                  onChange={(e) => setTransferNo(e.target.value)}
                  placeholder="TRF-305 (optional)"
                  type="text"
                  value={transferNo}
                />
              </label>

              <label className="tr-field">
                <span className="tr-label">Vehicle / Courier Ref</span>
                <input
                  className="tr-input tr-input--mono"
                  onChange={(e) => setVehicleRef(e.target.value)}
                  placeholder="Vehicle or AWB..."
                  type="text"
                  value={vehicleRef}
                />
              </label>
            </div>

            <label className="tr-field">
              <span className="tr-label">Quantity source location (for SKU scans and manual lines)</span>
              <select
                className="tr-select"
                disabled={!fromSiteId}
                onChange={(e) => setQuantityLocation(e.target.value)}
                value={quantityLocation}
              >
                <option value="">Select a source location…</option>
                {sourceLocations.map((location) => (
                  <option key={location.id} value={location.id}>
                    {location.code} · {location.name}
                  </option>
                ))}
                <option value="unassigned">Unassigned legacy stock</option>
              </select>
            </label>

            {/* Rapid Barcode Scan-to-Add Box */}
            <form className="tr-scan-bar" onSubmit={handleScanQueue}>
              <label
                className="tr-scan-input-wrap"
                htmlFor="dispatch-scan-input"
              >
                <span className="sr-only">
                  Scan IMEI or SKU to add to dispatch
                </span>
                <span aria-hidden="true" className="tr-scan-icon">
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
                  autoFocus
                  className="tr-scan-input"
                  id="dispatch-scan-input"
                  onChange={(e) => setScanInput(e.target.value)}
                  placeholder="Scan IMEI, 5-digit suffix, or SKU to add to dispatch..."
                  ref={scanInputRef}
                  type="text"
                  value={scanInput}
                />
              </label>
              <button className="tr-btn-secondary" type="submit">
                <span>+ Queue Unit</span>
              </button>
            </form>

            {/* Manual Selector Row for Dropdown Selection */}
            <div className="tr-manual-add-row">
              <label className="tr-field">
                <span className="tr-label">Or Select Product</span>
                <select
                  className="tr-select"
                  onChange={(e) => {
                    setManualProductId(e.target.value)
                    setManualUnitId('')
                  }}
                  value={manualProductId}
                >
                  <option value="">Choose product…</option>
                  {products.map((product) => (
                    <option key={product.id} value={product.id}>
                      {product.sku} · {product.brand} {product.model_name}
                    </option>
                  ))}
                </select>
              </label>

              {selectedManualProduct?.is_serialized ? (
                <label className="tr-field">
                  <span className="tr-label">Available Unit</span>
                  <select
                    className="tr-select tr-input--mono"
                    onChange={(e) => setManualUnitId(e.target.value)}
                    value={manualUnitId}
                  >
                    <option value="">Select IMEI / Serial…</option>
                    {manualAvailableUnits.map((unit) => (
                      <option key={unit.unitId} value={unit.unitId}>
                        {getIdentifier(unit)}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <label className="tr-field tr-field--qty">
                  <span className="tr-label">Qty</span>
                  <input
                    className="tr-input tr-input--mono"
                    min="1"
                    onChange={(e) => setManualQty(e.target.value)}
                    type="number"
                    value={manualQty}
                  />
                </label>
              )}

              <button
                className="tr-btn-secondary"
                disabled={!manualProductId}
                onClick={handleManualQueueAdd}
                type="button"
              >
                Add Line
              </button>
            </div>

            {dispatchError && (
              <div className="tr-alert tr-alert--error" role="alert">
                {dispatchError}
              </div>
            )}

            {/* Queued Units / SKUs Table */}
            <div className="tr-table-wrap">
              <table className="tr-table">
                <thead>
                  <tr>
                    <th scope="col">IMEI / Serial</th>
                    <th scope="col">Product &amp; Variant</th>
                    <th scope="col">Item Code</th>
                    <th scope="col">Source / Qty</th>
                    <th className="right" scope="col">
                      Remove
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {queuedItems.length === 0 ? (
                    <tr>
                      <td className="tr-empty-cell" colSpan={5}>
                        No units queued. Scan an IMEI or SKU above to stage a
                        dispatch.
                      </td>
                    </tr>
                  ) : (
                    queuedItems.map((item, idx) => (
                      <tr
                        className={idx === 0 ? 'tr-row-insert' : undefined}
                        key={item.key}
                      >
                        <td className="tr-mono">{item.identifier}</td>
                        <td>{item.productLabel}</td>
                        <td className="tr-mono tr-cell-muted">{item.sku}</td>
                        <td className="tr-mono tr-cell-muted">
                          {item.sourceLabel}{!item.isSerialized ? ` · Qty: ${item.quantity}` : ''}
                        </td>
                        <td className="right">
                          <button
                            aria-label={`Remove ${item.identifier}`}
                            className="tr-remove-btn"
                            onClick={() => handleRemoveQueuedItem(item.key)}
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
                    ))
                  )}
                </tbody>
              </table>
            </div>

            {/* Action Footer */}
            <footer className="tr-card-footer">
              <div className="tr-queue-summary">
                <span>Queued for dispatch:</span>
                <strong>
                  {totalQueuedUnits}{' '}
                  {totalQueuedUnits === 1 ? 'unit' : 'units'}
                </strong>
              </div>

              <button
                className="tr-btn-primary"
                disabled={isSavingDraft || queuedItems.length === 0}
                onClick={() => void handleSaveDraft()}
                type="button"
              >
                <svg
                  aria-hidden="true"
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <polyline points="6 9 6 2 18 2 18 9" />
                  <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2" />
                  <rect width="12" height="8" x="6" y="14" />
                </svg>
                <span>
                  {isSavingDraft ? 'Saving…' : 'Save Transfer Draft'}
                </span>
              </button>
            </footer>
          </section>

          {/* Right Column: Compact Active In-Transit Transfers Panel */}
          <aside
            aria-label="Active In-Transit Transfers"
            className="tr-card tr-card--aside"
          >
            <header className="tr-card-header">
              <div>
                <h2 className="tr-card-title">Active In-Transit</h2>
                <p className="tr-card-subtitle">Live inter-store dispatches</p>
              </div>
              <span className="tr-badge-warning">
                {activeInTransit.length} active
              </span>
            </header>

            {activeInTransit.length === 0 ? (
              <p className="tr-card-subtitle">
                No stock is currently in transit. Dispatch a saved draft or use
                &ldquo;Incoming to My Site&rdquo; to load a transfer for receiving.
              </p>
            ) : (
              <ul className="tr-transit-list">
                {activeInTransit.map((t) => (
                  <li className="tr-transit-item" key={t.id}>
                    <div className="tr-transit-top">
                      <button
                        className="tr-link-btn tr-mono"
                        onClick={() => {
                          setReceiveTransferId(t.id)
                          setActiveTab('incoming')
                          void loadTransferById(t.id)
                        }}
                        type="button"
                      >
                        {t.transferNo}
                      </button>
                      <span className="tr-badge-warning">
                        <span aria-hidden="true" className="tr-badge-dot" />
                        <span>dispatched</span>
                      </span>
                    </div>
                    <p className="tr-transit-route">{t.route}</p>
                    <div className="tr-transit-meta">
                      <span>
                        {t.courier} •{' '}
                        <span className="tr-mono">{t.count} units</span>
                      </span>
                      <span className="tr-mono">
                        {t.stockInTransit} in transit
                      </span>
                      <span className="tr-mono">{t.time}</span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </aside>
        </div>
      )}

      {/* Tab Panel 2: Incoming to My Site */}
      {activeTab === 'incoming' && (
        <section
          aria-labelledby="subtab-incoming"
          className="tr-card"
          role="tabpanel"
        >
          <header className="tr-card-header">
            <div>
              <h2 className="tr-card-title">Receive Incoming Transfer</h2>
              <p className="tr-card-subtitle">
                Look up an in-transit transfer by Transfer ID to verify and
                reconcile received quantities.
              </p>
            </div>
          </header>

          <form
            className="tr-receive-lookup"
            onSubmit={handleLoadTransferSubmit}
          >
            <label className="tr-field">
              <span className="tr-label">Transfer ID</span>
              <input
                className="tr-input tr-input--mono"
                onChange={(e) => setReceiveTransferId(e.target.value)}
                placeholder="Paste Transfer UUID..."
                required
                type="text"
                value={receiveTransferId}
              />
            </label>
            <button
              className="tr-btn-primary"
              disabled={isLoadingTransfer}
              type="submit"
            >
              {isLoadingTransfer ? 'Loading…' : 'Load Transfer'}
            </button>
          </form>

          {receiveError && (
            <div className="tr-alert tr-alert--error" role="alert">
              {receiveError}
            </div>
          )}

          {receiveNotice && (
            <div className="tr-alert tr-alert--success" role="status">
              {receiveNotice}
            </div>
          )}

          {receiveData && (
            <form
              className="tr-card"
              onSubmit={(e) => void handleReceiveSubmit(e)}
            >
              <div className="tr-card-header">
                <div>
                  <h3 className="tr-card-title tr-mono">
                    {receiveData.transfer.transferNo}
                  </h3>
                  <p className="tr-card-subtitle">
                    {receiveData.transfer.fromSiteCode} (
                    {receiveData.transfer.fromSiteName}) →{' '}
                    {receiveData.transfer.toSiteCode} (
                    {receiveData.transfer.toSiteName})
                  </p>
                </div>
                <span
                  className={
                    receiveData.transfer.status === 'received'
                      ? 'tr-badge-success'
                      : 'tr-badge-warning'
                  }
                >
                  <span aria-hidden="true" className="tr-badge-dot" />
                  <span>{receiveData.transfer.status}</span>
                </span>
              </div>

              {receiveData.transfer.status === 'dispatched' && (
                <div className="tr-alert tr-alert--warning" role="status">
                  Stock in transit: {receiveData.transfer.stockInTransit} units
                </div>
              )}

              <div className="tr-table-wrap">
                <table className="tr-table">
                  <thead>
                    <tr>
                      <th scope="col">Product</th>
                      <th scope="col">Identifier</th>
                      <th className="right" scope="col">
                        Dispatched
                      </th>
                      <th className="right" scope="col">
                        Received
                      </th>
                      <th scope="col">Discrepancy Note</th>
                    </tr>
                  </thead>
                  <tbody>
                    {receiveData.items.map((item, index) => (
                      <tr key={item.transferItemId}>
                        <td>
                          <span className="tr-mono">{item.sku}</span> ·{' '}
                          {item.brand} {item.modelName}
                        </td>
                        <td className="tr-mono tr-cell-muted">
                          {item.imeiPrimary || item.serialNumber || 'QTY'}
                        </td>
                        <td className="right tr-mono">{item.dispatchedQty}</td>
                        <td className="right">
                          <input
                            className="tr-input tr-input--mono"
                            max={item.dispatchedQty}
                            min={0}
                            onChange={(e) =>
                              updateReceiveLine(index, {
                                receivedQty: e.target.value,
                              })
                            }
                            style={{ width: '80px', textAlign: 'right' }}
                            type="number"
                            value={receiveLines[index]?.receivedQty ?? ''}
                          />
                        </td>
                        <td>
                          <input
                            className="tr-input"
                            onChange={(e) =>
                              updateReceiveLine(index, {
                                discrepancyNote: e.target.value,
                              })
                            }
                            placeholder="Optional note..."
                            type="text"
                            value={receiveLines[index]?.discrepancyNote ?? ''}
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {hasShortfall && (
                <div className="tr-alert tr-alert--warning" role="status">
                  Shortfall detected: a Manager Note is required to complete
                  partial receiving.
                </div>
              )}

              <label className="tr-field">
                <span className="tr-label">
                  Manager Note {hasShortfall ? '(required for shortfall)' : ''}
                </span>
                <input
                  className="tr-input"
                  onChange={(e) => setManagerNote(e.target.value)}
                  placeholder="Explain any missing or damaged units..."
                  required={hasShortfall}
                  type="text"
                  value={managerNote}
                />
              </label>

              <footer className="tr-card-footer">
                <span className="tr-card-subtitle">
                  Vehicle / Ref: {receiveData.transfer.vehicleRef || '—'}
                </span>
                <button
                  className="tr-btn-primary"
                  disabled={
                    isReceiving || receiveData.transfer.status !== 'dispatched'
                  }
                  type="submit"
                >
                  {isReceiving ? 'Confirming…' : 'Confirm Receipt'}
                </button>
              </footer>
            </form>
          )}
        </section>
      )}

      {/* Tab Panel 3: All Transfers & Printable Challan */}
      {activeTab === 'all' && (
        <section
          aria-labelledby="subtab-all"
          className="tr-card"
          role="tabpanel"
        >
          <header className="tr-card-header">
            <div>
              <h2 className="tr-card-title">All Transfers &amp; Challans</h2>
              <p className="tr-card-subtitle">
                Audit log of inter-store dispatches and printable stock transfer
                challans.
              </p>
            </div>
          </header>

          {transferActionError && (
            <div className="tr-alert tr-alert--error" role="alert">
              {transferActionError}
            </div>
          )}

          {printNote && (
            <div className="tr-print-note">
              <div className="tr-card-header">
                <div>
                  <h3 className="tr-card-title tr-mono">
                    Challan: {printNote.transferNo}
                  </h3>
                  <p className="tr-card-subtitle">
                    {printNote.fromSite} → {printNote.toSite} · Ref:{' '}
                    {printNote.vehicleRef}
                  </p>
                </div>
                <button
                  className="tr-btn-secondary"
                  onClick={() => window.print()}
                  type="button"
                >
                  Print Challan
                </button>
              </div>
              <div className="tr-table-wrap">
                <table className="tr-table">
                  <thead>
                    <tr>
                      <th scope="col">Item</th>
                      <th scope="col">Identifiers</th>
                      <th className="right" scope="col">
                        Qty
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {printNote.items.map((item, idx) => (
                      <tr key={idx}>
                        <td>{item.label}</td>
                        <td className="tr-mono tr-cell-muted">
                          {item.identifiers}
                        </td>
                        <td className="right tr-mono">{item.quantity}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          <div className="tr-table-wrap">
            <table className="tr-table">
              <thead>
                <tr>
                  <th scope="col">Challan No.</th>
                  <th scope="col">Route</th>
                  <th scope="col">Courier / Ref</th>
                  <th className="right" scope="col">
                    Units
                  </th>
                  <th scope="col">Status</th>
                  <th className="right" scope="col">
                    Stock in Transit
                  </th>
                  <th scope="col">Updated</th>
                  <th scope="col">Action</th>
                </tr>
              </thead>
              <tbody>
                {trackedTransfers.length === 0 ? (
                  <tr>
                    <td className="tr-empty-cell" colSpan={8}>
                      No transfers have been created yet.
                    </td>
                  </tr>
                ) : (
                  trackedTransfers.map((t) => (
                    <tr key={t.id}>
                      <td>
                        <button
                          className="tr-link-btn tr-mono"
                          onClick={() => {
                            setReceiveTransferId(t.id)
                            setActiveTab('incoming')
                            void loadTransferById(t.id)
                          }}
                          type="button"
                        >
                          {t.transferNo}
                        </button>
                      </td>
                      <td>{t.route}</td>
                      <td className="tr-cell-muted">{t.courier}</td>
                      <td className="right tr-mono">{t.count}</td>
                      <td>
                        <span
                          className={
                            t.status === 'received'
                              ? 'tr-badge-success'
                              : 'tr-badge-warning'
                          }
                        >
                          <span aria-hidden="true" className="tr-badge-dot" />
                          <span>{t.status}</span>
                        </span>
                      </td>
                      <td className="right tr-mono">{t.stockInTransit}</td>
                      <td className="tr-mono tr-cell-muted">{t.time}</td>
                      <td>
                        {t.status === 'draft' ? (
                          <button
                            className="tr-btn-secondary"
                            disabled={dispatchingTransferId === t.id}
                            onClick={() => void handleDispatchTransfer(t.id)}
                            type="button"
                          >
                            {dispatchingTransferId === t.id
                              ? 'Dispatching…'
                              : 'Dispatch'}
                          </button>
                        ) : t.status === 'dispatched' ? (
                          <button
                            className="tr-btn-secondary"
                            onClick={() => {
                              setReceiveTransferId(t.id)
                              setActiveTab('incoming')
                              void loadTransferById(t.id)
                            }}
                            type="button"
                          >
                            Receive
                          </button>
                        ) : (
                          '—'
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {toastMessage && (
        <div aria-live="polite" className="tr-toast" role="status">
          <span aria-hidden="true" className="tr-toast-icon">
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
