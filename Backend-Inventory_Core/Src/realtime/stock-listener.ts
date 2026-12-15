import { Client } from 'pg';
import { emitCommittedStockUpdate, emitStockResync, type CommittedStockUpdate } from './socket';

function isStockUpdate(value: unknown): value is CommittedStockUpdate {
  if (typeof value !== 'object' || value === null) return false;
  const update = value as Record<string, unknown>;
  return typeof update.companyId === 'string'
    && typeof update.siteId === 'string'
    && (update.locationId === null || typeof update.locationId === 'string')
    && typeof update.itemId === 'string'
    && typeof update.productId === 'string'
    && typeof update.stockStatus === 'string'
    && typeof update.stock === 'number' && Number.isInteger(update.stock)
    && typeof update.lastMovementId === 'string'
    && typeof update.updatedAt === 'string'
    && typeof update.revision === 'string' && /^\d+$/.test(update.revision);
}

export async function startStockListener(): Promise<() => Promise<void>> {
  let stopped = false;
  let client: Client | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;

  function scheduleReconnect(): void {
    if (stopped || retry) return;
    retry = setTimeout(() => {
      retry = null;
      void connect().catch((error: unknown) => {
        console.error('[Stock listener] Reconnection failed', error);
        scheduleReconnect();
      });
    }, 2000);
  }

  async function connect(): Promise<void> {
    const connection = new Client({ connectionString: process.env.DATABASE_URL });
    await connection.connect();
    try {
      await connection.query('LISTEN stock_updates');
    } catch (error) {
      await connection.end();
      throw error;
    }
    if (stopped) {
      await connection.end();
      return;
    }
    client = connection;
    connection.on('notification', (message) => {
      if (message.channel !== 'stock_updates' || !message.payload) return;
      try {
        const payload: unknown = JSON.parse(message.payload);
        if (!isStockUpdate(payload)) throw new Error('Invalid stock update payload');
        emitCommittedStockUpdate(payload);
      } catch (error) {
        console.error('[Stock listener] Invalid notification', error);
      }
    });
    const reconnect = (error?: Error) => {
      if (client !== connection || stopped) return;
      client = null;
      console.error('[Stock listener] Connection lost', error);
      void connection.end().catch((endError: unknown) =>
        console.error('[Stock listener] Failed to close connection', endError),
      );
      scheduleReconnect();
    };
    connection.on('error', reconnect);
    connection.on('end', reconnect);
    emitStockResync();
  }

  await connect();
  return async () => {
    stopped = true;
    if (retry) clearTimeout(retry);
    if (client) await client.end();
  };
}
