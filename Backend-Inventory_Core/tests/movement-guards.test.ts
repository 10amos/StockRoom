import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PoolClient } from 'pg';

vi.mock('../Src/config/db', () => ({ pgPool: {} }));

import { appendMovement } from '../Src/services/movement-ledger.service';

const input = {
  companyId: 'company-a',
  siteId: 'site-a',
  productId: 'product-a',
  movementType: 'SALE' as const,
  stockStatus: 'SEALED' as const,
  deltaQty: -1,
  unitId: 'unit-a',
  actorUserId: 'user-a',
};

describe('serialized movement guards', () => {
  const query = vi.fn();
  const client = { query } as unknown as PoolClient;

  beforeEach(() => {
    query.mockReset();
    query.mockImplementation((sql: string) => {
      if (sql.includes('FROM sites')) return { rowCount: 1, rows: [{ id: 'site-a' }] };
      if (sql.includes('FROM item_variants')) {
        return { rowCount: 1, rows: [{ id: 'variant-a', product_id: 'product-a' }] };
      }
      if (sql.includes('SELECT is_serialized')) return { rowCount: 1, rows: [{ is_serialized: true }] };
      if (sql.includes('FROM inventory_units')) {
        return { rowCount: 1, rows: [{ id: 'unit-a', status: 'AVAILABLE', site_id: 'site-a', location_id: null }] };
      }
      if (sql.includes('FROM stock_movements')) {
        return { rows: [{ site_id: 'site-a', location_id: null, stock_status: 'DEMO', quantity: 1 }] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });
  });

  it('rejects selling a demo unit from the sealed bucket', async () => {
    await expect(appendMovement(client, input)).rejects.toMatchObject({ statusCode: 409 });
    expect(query.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO stock_movements'))).toBe(false);
  });

  it('requires a unit for a serialized product', async () => {
    await expect(appendMovement(client, { ...input, unitId: null })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('rejects a unit belonging to a different product or tenant', async () => {
    query.mockImplementation((sql: string, values: unknown[]) => {
      if (sql.includes('FROM sites')) return { rowCount: 1, rows: [{ id: 'site-a' }] };
      if (sql.includes('FROM item_variants')) return { rowCount: 1, rows: [{ id: 'variant-a', product_id: 'product-a' }] };
      if (sql.includes('SELECT is_serialized')) return { rowCount: 1, rows: [{ is_serialized: true }] };
      if (sql.includes('FROM inventory_units')) {
        expect(values).toEqual(['unit-a', 'company-a', 'product-a']);
        return { rowCount: 0, rows: [] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    await expect(appendMovement(client, input)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('prevents a unit from being added to a second stock state', async () => {
    await expect(appendMovement(client, { ...input, deltaQty: 1 })).rejects.toMatchObject({ statusCode: 409 });
  });

  it('rejects adding stock to a location different from the unit record', async () => {
    await expect(appendMovement(client, { ...input, deltaQty: 1, siteId: 'site-b' }))
      .rejects.toMatchObject({ statusCode: 409 });
  });
});
