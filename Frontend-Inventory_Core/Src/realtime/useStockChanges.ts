import { useRealtimeEvent } from './SocketProvider'
import type { StockInvalidatedEvent } from './SocketProvider'

export function useStockChanges(handler: (payload: StockInvalidatedEvent) => void): void {
  useRealtimeEvent('stock:invalidated', handler)
  useRealtimeEvent('stock:updated', (payload) => {
    handler({
      companyId: payload.companyId,
      source: 'ledger_movement',
      productId: payload.productId,
      siteId: payload.siteId,
      timestamp: payload.updatedAt,
    })
  })
  useRealtimeEvent('stock:resync', () => {
    handler({ companyId: '', source: 'reconnect', timestamp: new Date().toISOString() })
  })
}
