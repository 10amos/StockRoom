import { Router } from 'express';
import { pgPool, redis } from '../../config/db';
import authRoutes from './auth.routes';
import productRoutes from './products.routes';
import stockRoutes from './stock.routes';
import receiptRoutes from './receipts.routes';
import transferRoutes from './transfers.routes';
import countRoutes from './counts.routes';
import unitRoutes from './units.routes';
import importRoutes from './imports.routes';
import adminRoutes from './admin.routes';
import ledgerRoutes from './ledger.routes';
import siteRoutes from './sites.routes';
import purchaseOrderRoutes from './purchase-orders.routes';

const v1 = Router();

v1.get('/health', async (_req, res) => {
  try {
    await pgPool.query('SELECT 1');
    const pong = await redis.ping();
    res.status(200).json({ status: 'ok', postgres: 'up', redis: pong });
  } catch {
    res.status(503).json({ status: 'degraded', postgres: 'unavailable' });
  }
});

v1.use('/auth', authRoutes);
v1.use('/products', productRoutes);
v1.use('/stock', stockRoutes);
v1.use('/receipts', receiptRoutes);
v1.use('/transfers', transferRoutes);
v1.use('/counts', countRoutes);
v1.use('/units', unitRoutes);
v1.use('/imports', importRoutes);
v1.use('/admin', adminRoutes);
v1.use('/ledger', ledgerRoutes);
v1.use('/sites', siteRoutes);
v1.use('/purchase-orders', purchaseOrderRoutes);

export default v1;