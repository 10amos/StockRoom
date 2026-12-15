import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { ReactNode } from 'react'
import { io } from 'socket.io-client'
import type { Socket } from 'socket.io-client'
import { useAuth } from '../auth/useAuth'
import { acceptStockRevision } from './stockRevision'

export type SocketConnectionStatus = 'live' | 'reconnecting' | 'disconnected'

export type RealtimeEventName =
  | 'stock:updated'
  | 'stock:invalidated'
  | 'stock:resync'
  | 'unit:status_changed'
  | 'transfer:updated'
  | 'count:escalated'

export interface StockUpdatedEvent {
  companyId: string
  siteId: string
  locationId: string | null
  itemId: string
  productId: string
  stockStatus: string
  stock: number
  lastMovementId: string
  updatedAt: string
  revision: string
}

export interface StockInvalidatedEvent {
  companyId: string
  source: 'receipt' | 'ledger_movement' | 'transfer_dispatch' | 'transfer_receive' | 'count_approve' | 'legacy_import' | 'reconnect'
  productId?: string
  siteId?: string
  quantityDelta?: number
  referenceNo?: string
  batchId?: string
  loadedCount?: number
  correctedCount?: number
  excludedCount?: number
  timestamp: string
}

export interface UnitStatusChangedEvent {
  companyId: string
  unitId: string
  status: string
  previousStatus?: string
  siteId?: string | null
  productId?: string
  billNumber?: string
  replacementUnitId?: string
  timestamp: string
}

export interface TransferUpdatedEvent {
  companyId: string
  transferId: string
  transferNo?: string
  status: string
  fromSiteId?: string
  toSiteId?: string
  timestamp: string
}

export interface CountEscalatedEvent {
  companyId: string
  countId: string
  siteId: string
  scopeLabel?: string
  status: 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED'
  requiresEscalation: boolean
  timestamp: string
}

export interface RealtimeEventMap {
  'stock:updated': StockUpdatedEvent
  'stock:invalidated': StockInvalidatedEvent
  'stock:resync': undefined
  'unit:status_changed': UnitStatusChangedEvent
  'transfer:updated': TransferUpdatedEvent
  'count:escalated': CountEscalatedEvent
}

export interface ToastItem {
  id: number
  title: string
  detail?: string
}

type AnyListener = (payload: unknown) => void

interface SocketContextValue {
  status: SocketConnectionStatus
  subscribe: <K extends RealtimeEventName>(
    event: K,
    listener: (payload: RealtimeEventMap[K]) => void,
  ) => () => void
  notify: (title: string, detail?: string) => void
}

const SocketContext = createContext<SocketContextValue | null>(null)

function getSocketBaseUrl(): string {
  const apiUrl = (
    import.meta.env.VITE_API_URL ||
    (import.meta.env.DEV ? 'http://localhost:4000/api/v1' : '')
  ).replace(/\/+$/, '')
  return apiUrl.replace(/\/api\/v\d+$/, '')
}

const AUTH_FAILURE_MESSAGES = [
  'Invalid or expired token',
  'Account is inactive',
  'Missing authentication token',
]

export function SocketProvider({ children }: { children: ReactNode }) {
  const { token, logout } = useAuth()
  const [status, setStatus] = useState<SocketConnectionStatus>(
    token ? 'reconnecting' : 'disconnected',
  )
  const [toasts, setToasts] = useState<ToastItem[]>([])
  const socketRef = useRef<Socket | null>(null)
  const listenersRef = useRef<Map<RealtimeEventName, Set<AnyListener>>>(new Map())
  const toastIdRef = useRef(0)

  const notify = useCallback((title: string, detail?: string) => {
    const id = ++toastIdRef.current
    setToasts((prev) => [...prev.slice(-3), { id, title, detail }])
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((item) => item.id !== id))
    }, 4000)
  }, [])

  const subscribe = useCallback(
    <K extends RealtimeEventName>(
      event: K,
      listener: (payload: RealtimeEventMap[K]) => void,
    ) => {
      let set = listenersRef.current.get(event)
      if (!set) {
        set = new Set()
        listenersRef.current.set(event, set)
      }
      const wrapped = listener as AnyListener
      set.add(wrapped)

      return () => {
        const currentSet = listenersRef.current.get(event)
        currentSet?.delete(wrapped)
      }
    },
    [],
  )

  useEffect(() => {
    if (!token) {
      if (socketRef.current) {
        socketRef.current.disconnect()
        socketRef.current = null
      }
      setStatus('disconnected')
      return
    }

    setStatus('reconnecting')
    const socket = io(getSocketBaseUrl(), {
      auth: { token },
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionDelay: 1500,
      reconnectionDelayMax: 8000,
    })
    socketRef.current = socket
    const revisions = new Map<string, bigint>()

    const dispatch = (event: RealtimeEventName) => (payload: unknown) => {
      if (event === 'stock:updated') {
        if (!acceptStockRevision(revisions, payload as StockUpdatedEvent)) return
      }
      const set = listenersRef.current.get(event)
      if (!set) return
      for (const fn of set) {
        fn(payload)
      }
    }

    const events: RealtimeEventName[] = [
      'stock:updated',
      'stock:invalidated',
      'stock:resync',
      'unit:status_changed',
      'transfer:updated',
      'count:escalated',
    ]
    const handlers = events.map((event) => {
      const handler = dispatch(event)
      socket.on(event, handler)
      return { event, handler }
    })

    const onConnect = () => {
      setStatus('live')
      dispatch('stock:resync')(undefined)
    }

    const onDisconnect = () => {
      setStatus('reconnecting')
    }

    const onReconnectAttempt = () => {
      setStatus('reconnecting')
    }

    const onConnectError = (err: Error) => {
      if (AUTH_FAILURE_MESSAGES.some((msg) => err.message.includes(msg))) {
        socket.disconnect()
        setStatus('disconnected')
        logout()
        return
      }
      setStatus('reconnecting')
    }

    socket.on('connect', onConnect)
    socket.on('disconnect', onDisconnect)
    socket.on('connect_error', onConnectError)
    socket.io.on('reconnect_attempt', onReconnectAttempt)

    return () => {
      for (const { event, handler } of handlers) {
        socket.off(event, handler)
      }
      socket.off('connect', onConnect)
      socket.off('disconnect', onDisconnect)
      socket.off('connect_error', onConnectError)
      socket.io.off('reconnect_attempt', onReconnectAttempt)
      socket.disconnect()
      if (socketRef.current === socket) {
        socketRef.current = null
      }
    }
  }, [logout, token])

  const value = useMemo(
    () => ({
      status,
      subscribe,
      notify,
    }),
    [notify, status, subscribe],
  )

  return (
    <SocketContext.Provider value={value}>
      {children}
      {toasts.length > 0 && (
        <div
          aria-live="polite"
          aria-atomic="false"
          className="realtime-toast-stack"
          role="status"
        >
          {toasts.map((toast) => (
            <div className="realtime-toast" key={toast.id}>
              <strong>{toast.title}</strong>
              {toast.detail && <span>{toast.detail}</span>}
            </div>
          ))}
        </div>
      )}
    </SocketContext.Provider>
  )
}

export function useRealtime(): SocketContextValue {
  const ctx = useContext(SocketContext)
  if (!ctx) {
    throw new Error('useRealtime must be used inside SocketProvider')
  }
  return ctx
}

export function useRealtimeEvent<K extends RealtimeEventName>(
  event: K,
  handler: (payload: RealtimeEventMap[K]) => void,
): void {
  const { subscribe } = useRealtime()
  const handlerRef = useRef(handler)
  handlerRef.current = handler

  useEffect(() => {
    return subscribe(event, (payload) => {
      handlerRef.current(payload)
    })
  }, [event, subscribe])
}
