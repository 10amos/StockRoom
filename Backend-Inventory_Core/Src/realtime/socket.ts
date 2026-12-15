import type { Server as HttpServer } from 'http';
import jwt from 'jsonwebtoken';
import { Server } from 'socket.io';
import { pgPool } from '../config/db';
import type { AuthPayload, UserRole } from '../middleware/auth';

const JWT_SECRET = process.env.JWT_SECRET || 'stockroom_dev_secret_change_in_prod';

export interface StockUpdatedPayload {
  companyId: string;
  source:
    | 'receipt'
    | 'ledger_movement'
    | 'transfer_dispatch'
    | 'transfer_receive'
    | 'count_approve'
    | 'legacy_import';
  productId?: string;
  siteId?: string;
  quantityDelta?: number;
  referenceNo?: string;
  batchId?: string;
  loadedCount?: number;
  correctedCount?: number;
  excludedCount?: number;
  timestamp: string;
}

export interface UnitStatusChangedPayload {
  companyId: string;
  unitId: string;
  status: string;
  previousStatus?: string;
  siteId?: string | null;
  productId?: string;
  billNumber?: string;
  replacementUnitId?: string;
  timestamp: string;
}

export interface TransferUpdatedPayload {
  companyId: string;
  transferId: string;
  transferNo?: string;
  status: string;
  fromSiteId?: string;
  toSiteId?: string;
  timestamp: string;
}

export interface CountEscalatedPayload {
  companyId: string;
  countId: string;
  siteId: string;
  scopeLabel?: string;
  status: 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED';
  requiresEscalation: boolean;
  timestamp: string;
}

let io: Server | null = null;

export function companyRoom(companyId: string): string {
  return `company:${companyId}`;
}

export function companySiteRoom(companyId: string, siteId: string): string {
  return `company:${companyId}:site:${siteId}`;
}

export function initSocketServer(httpServer: HttpServer): Server {
  const allowedOrigins = new Set(
    (process.env.FRONTEND_URL || 'http://localhost:5173,http://127.0.0.1:5173')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
  );
  io = new Server(httpServer, {
    cors: {
      origin: (origin, callback) => {
        callback(null, !origin || allowedOrigins.has(origin));
      },
      methods: ['GET', 'POST'],
    },
  });

  io.use(async (socket, next) => {
    const rawToken = socket.handshake.auth?.token;
    if (typeof rawToken !== 'string' || !rawToken.trim()) {
      next(new Error('Missing authentication token'));
      return;
    }

    const token = rawToken.startsWith('Bearer ') ? rawToken.slice(7).trim() : rawToken.trim();

    let decoded: AuthPayload;
    try {
      decoded = jwt.verify(token, JWT_SECRET) as AuthPayload;
    } catch {
      next(new Error('Invalid or expired token'));
      return;
    }

    try {
      const userRes = await pgPool.query<{ is_active: boolean; role: UserRole }>(
        `SELECT is_active, role
         FROM users
         WHERE id = $1 AND company_id = $2`,
        [decoded.userId, decoded.companyId],
      );

      const user = userRes.rows[0];
      if (!user || !user.is_active) {
        next(new Error('Account is inactive or no longer authorized'));
        return;
      }

      const siteRes =
        user.role === 'ADMINISTRATOR' || user.role === 'CENTRAL_STORE'
          ? await pgPool.query<{ site_id: string }>(
              `SELECT id AS site_id
               FROM sites
               WHERE company_id = $1`,
              [decoded.companyId],
            )
          : await pgPool.query<{ site_id: string }>(
              `SELECT us.site_id
               FROM user_sites us
               JOIN sites s ON s.id = us.site_id
               WHERE us.user_id = $1 AND s.company_id = $2`,
              [decoded.userId, decoded.companyId],
            );

      socket.data.auth = {
        userId: decoded.userId,
        companyId: decoded.companyId,
        role: user.role,
        assignedSiteIds: siteRes.rows.map((r) => r.site_id),
      } satisfies AuthPayload;

      next();
    } catch {
      next(new Error('Failed to verify session state'));
    }
  });

  io.on('connection', (socket) => {
    const auth = socket.data.auth as AuthPayload | undefined;
    if (!auth) {
      socket.disconnect(true);
      return;
    }

    void socket.join(companyRoom(auth.companyId));
    for (const siteId of auth.assignedSiteIds) {
      void socket.join(companySiteRoom(auth.companyId, siteId));
    }
  });

  return io;
}

export function emitStockUpdated(
  companyId: string,
  payload: Omit<StockUpdatedPayload, 'companyId' | 'timestamp'>,
): void {
  if (!io) return;
  io.to(companyRoom(companyId)).emit('stock:invalidated', {
    ...payload,
    companyId,
    timestamp: new Date().toISOString(),
  } satisfies StockUpdatedPayload);
}

export interface CommittedStockUpdate {
  companyId: string;
  siteId: string;
  locationId: string | null;
  itemId: string;
  productId: string;
  stockStatus: string;
  stock: number;
  lastMovementId: string;
  updatedAt: string;
  revision: string;
}

export function emitCommittedStockUpdate(payload: CommittedStockUpdate): void {
  io?.to(companySiteRoom(payload.companyId, payload.siteId)).emit('stock:updated', payload);
}

export function emitStockResync(): void {
  io?.emit('stock:resync');
}

export function emitUnitStatusChanged(
  companyId: string,
  payload: Omit<UnitStatusChangedPayload, 'companyId' | 'timestamp'>,
): void {
  if (!io) return;
  io.to(companyRoom(companyId)).emit('unit:status_changed', {
    ...payload,
    companyId,
    timestamp: new Date().toISOString(),
  } satisfies UnitStatusChangedPayload);
}

export function emitTransferUpdated(
  companyId: string,
  payload: Omit<TransferUpdatedPayload, 'companyId' | 'timestamp'>,
): void {
  if (!io) return;
  io.to(companyRoom(companyId)).emit('transfer:updated', {
    ...payload,
    companyId,
    timestamp: new Date().toISOString(),
  } satisfies TransferUpdatedPayload);
}

export function emitCountEscalated(
  companyId: string,
  payload: Omit<CountEscalatedPayload, 'companyId' | 'timestamp'>,
): void {
  if (!io) return;
  io.to(companyRoom(companyId)).emit('count:escalated', {
    ...payload,
    companyId,
    timestamp: new Date().toISOString(),
  } satisfies CountEscalatedPayload);
}
