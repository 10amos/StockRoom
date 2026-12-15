export interface StockRevision {
  companyId: string
  siteId: string
  locationId: string | null
  itemId: string
  stockStatus: string
  revision: string
}

export function acceptStockRevision(revisions: Map<string, bigint>, update: StockRevision): boolean {
  if (!update || typeof update.revision !== 'string' || !/^\d+$/.test(update.revision)) {
    console.error('Invalid stock update received', update)
    return false
  }
  const key = JSON.stringify([update.companyId, update.siteId, update.locationId, update.itemId, update.stockStatus])
  const revision = BigInt(update.revision)
  const previous = revisions.get(key)
  if (previous !== undefined && revision <= previous) return false
  revisions.set(key, revision)
  return true
}
