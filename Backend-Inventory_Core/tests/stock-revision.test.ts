import { describe, expect, it } from 'vitest';
import { acceptStockRevision } from '../../Frontend-Inventory_Core/Src/realtime/stockRevision';

describe('stock update ordering', () => {
  it('rejects duplicate and older revisions without mixing stock buckets', () => {
    const revisions = new Map<string, bigint>();
    const event = {
      companyId: 'company', siteId: 'site', locationId: null,
      itemId: 'item', stockStatus: 'SEALED', revision: '9007199254740994',
    };
    expect(acceptStockRevision(revisions, event)).toBe(true);
    expect(acceptStockRevision(revisions, event)).toBe(false);
    expect(acceptStockRevision(revisions, { ...event, revision: '9007199254740993' })).toBe(false);
    expect(acceptStockRevision(revisions, { ...event, stockStatus: 'DEMO', revision: '1' })).toBe(true);
    expect(acceptStockRevision(revisions, { ...event, revision: '9007199254740995' })).toBe(true);
  });
});
