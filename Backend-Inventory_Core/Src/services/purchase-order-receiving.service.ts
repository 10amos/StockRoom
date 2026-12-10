import { pgPool } from '../config/db';
import { isValidImei15 } from '../utils/imei';
import { appendMovement } from './movement-ledger.service';

export interface ReceivedUnitInput {
  imeiPrimary?: string;
  imeiSecondary?: string;
  serialNumber?: string;
}

export interface PurchaseOrderReceiptLineInput {
  poLineId: string;
  quantity?: number;
  units?: ReceivedUnitInput[];
}

export interface ReceivePurchaseOrderInput {
  purchaseOrderId: string;
  companyId: string;
  userId: string;
  locationId?: string;
  notes?: string;
  lines: PurchaseOrderReceiptLineInput[];
}

export interface ReceivedUnit {
  id: string;
  productId: string;
  imeiPrimary: string | null;
  imeiSecondary: string | null;
  serialNumber: string | null;
  status: 'AVAILABLE';
  needsCorrection: boolean;
}

export interface PurchaseOrderReceiptResult {
  receiptId: string;
  purchaseOrderId: string;
  status: 'PARTIALLY_RECEIVED' | 'RECEIVED';
  locationId: string;
  lines: Array<{ poLineId: string; receivedQuantity: number; totalReceivedQuantity: number }>;
  units: ReceivedUnit[];
}

export class PurchaseOrderReceiptError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
    this.name = 'PurchaseOrderReceiptError';
  }
}

function assertUniquePayloadIdentifiers(lines: PurchaseOrderReceiptLineInput[]): string[] {
  const identifiers: string[] = [];
  const seen = new Set<string>();

  for (const line of lines) {
    for (const unit of line.units ?? []) {
      for (const rawIdentifier of [unit.imeiPrimary, unit.imeiSecondary, unit.serialNumber]) {
        if (!rawIdentifier) continue;
        const identifier = rawIdentifier.trim().toUpperCase();
        if (seen.has(identifier)) {
          throw new PurchaseOrderReceiptError('Duplicate serial or IMEI in receipt payload', 400);
        }
        seen.add(identifier);
        identifiers.push(identifier);
      }
    }
  }

  return identifiers;
}

function throwReceiptError(message: string, statusCode: number): never {
  throw new PurchaseOrderReceiptError(message, statusCode);
}

export async function receivePurchaseOrder(
  input: ReceivePurchaseOrderInput,
): Promise<PurchaseOrderReceiptResult> {
  const identifiers = assertUniquePayloadIdentifiers(input.lines);
  const client = await pgPool.connect();
  let transactionOpen = false;

  try {
    await client.query('BEGIN');
    transactionOpen = true;

    const poResult = await client.query(
      `SELECT id, po_number, site_id, status
       FROM purchase_orders
       WHERE id = $1 AND company_id = $2
       FOR UPDATE`,
      [input.purchaseOrderId, input.companyId],
    );
    if (poResult.rowCount === 0) {
      throwReceiptError('Purchase order not found', 404);
    }
    const purchaseOrder = poResult.rows[0];

    const lineResult = await client.query(
      `SELECT pol.id, pol.product_id, pol.ordered_qty, pol.received_qty,
              p.is_serialized, p.category
       FROM po_lines pol
       JOIN products p ON p.id = pol.product_id
       WHERE pol.po_id = $1
       ORDER BY pol.id
       FOR UPDATE OF pol`,
      [input.purchaseOrderId],
    );
    const poLines = new Map(lineResult.rows.map((line) => [line.id, line]));
    if (poLines.size === 0) {
      throwReceiptError('Purchase order has no lines', 409);
    }

    const seenLineIds = new Set<string>();
    const receiptLines = input.lines.map((line) => {
      if (seenLineIds.has(line.poLineId)) {
        throw new PurchaseOrderReceiptError('Each purchase order line may appear only once', 400);
      }
      seenLineIds.add(line.poLineId);

      const poLine = poLines.get(line.poLineId);
      if (!poLine) {
        throw new PurchaseOrderReceiptError(
          `Purchase order line ${line.poLineId} does not belong to this order`,
          400,
        );
      }

      const units = line.units ?? [];
      let receivedQuantity: number;
      if (poLine.is_serialized) {
        if (units.length === 0 || (line.quantity !== undefined && line.quantity !== units.length)) {
          throw new PurchaseOrderReceiptError(
            `Serialized line ${line.poLineId} requires one identifier record per received unit`,
            400,
          );
        }
        receivedQuantity = units.length;
      } else {
        if (units.length > 0 || line.quantity === undefined) {
          throw new PurchaseOrderReceiptError(
            `Non-serialized line ${line.poLineId} requires a quantity and no unit identifiers`,
            400,
          );
        }
        receivedQuantity = line.quantity;
      }

      if (poLine.received_qty + receivedQuantity > poLine.ordered_qty) {
        throw new PurchaseOrderReceiptError(
          `Received quantity exceeds ordered quantity for line ${line.poLineId}`,
          400,
        );
      }

      return { input: line, poLine, units, receivedQuantity };
    });

    if (receiptLines.length === 0) {
      throw new PurchaseOrderReceiptError('At least one purchase order line is required', 400);
    }
    if (lineResult.rows.every((line) => line.received_qty >= line.ordered_qty)) {
      throw new PurchaseOrderReceiptError('Purchase order has already been fully received', 409);
    }

    const locationResult = input.locationId
      ? await client.query(
          `SELECT id FROM locations
           WHERE id = $1 AND company_id = $2 AND site_id = $3 AND is_active = TRUE`,
          [input.locationId, input.companyId, purchaseOrder.site_id],
        )
      : await client.query(
          `SELECT id FROM locations
           WHERE company_id = $1 AND site_id = $2 AND is_active = TRUE AND is_default = TRUE
           ORDER BY id
           LIMIT 1`,
          [input.companyId, purchaseOrder.site_id],
        );
    if (locationResult.rowCount === 0) {
      throwReceiptError(
        input.locationId
          ? 'Location is not active or does not belong to the purchase order site'
          : 'Purchase order site has no active default location',
        400,
      );
    }
    const locationId = locationResult.rows[0].id as string;

    if (identifiers.length > 0) {
      for (const identifier of [...identifiers].sort()) {
        await client.query(
          'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [`${input.companyId}:${identifier}`],
        );
      }

      const existingIdentifier = await client.query(
        `SELECT id
         FROM inventory_units
         WHERE company_id = $1
           AND (
             UPPER(imei_primary) = ANY($2::text[])
             OR UPPER(imei_secondary) = ANY($2::text[])
             OR UPPER(serial_number) = ANY($2::text[])
           )
         LIMIT 1`,
        [input.companyId, identifiers],
      );
      if ((existingIdentifier.rowCount ?? 0) > 0) {
        throwReceiptError('Serial or IMEI already exists in this company', 400);
      }
    }

    const productIds = [...new Set(receiptLines.map((line) => line.poLine.product_id))].sort();
    for (const productId of productIds) {
      const productResult = await client.query(
        'SELECT id FROM products WHERE id = $1 AND company_id = $2 FOR UPDATE',
        [productId, input.companyId],
      );
      if (productResult.rowCount === 0) {
        throwReceiptError('Purchase order product is no longer available', 409);
      }
    }

    const receiptResult = await client.query(
      `INSERT INTO purchase_receipts (company_id, po_id, received_by, location_id, notes)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [input.companyId, input.purchaseOrderId, input.userId, locationId, input.notes ?? null],
    );
    const receiptId = receiptResult.rows[0].id as string;
    const createdUnits: ReceivedUnit[] = [];
    const responseLines: PurchaseOrderReceiptResult['lines'] = [];
    const balances = new Map<string, number>();

    for (const { poLine, units, receivedQuantity } of receiptLines) {
      const receiptLineResult = await client.query(
        `INSERT INTO purchase_receipt_lines (receipt_id, po_line_id, received_qty)
         VALUES ($1, $2, $3)
         RETURNING id`,
        [receiptId, poLine.id, receivedQuantity],
      );
      const receiptLineId = receiptLineResult.rows[0].id as string;
      const balanceKey = `${purchaseOrder.site_id}:${poLine.product_id}`;
      let balance: number;
      const currentBalance = balances.get(balanceKey);
      if (currentBalance === undefined) {
        const balanceResult = await client.query(
          `SELECT COALESCE(running_balance, 0)::int AS balance
           FROM stock_ledger
           WHERE company_id = $1 AND product_id = $2 AND site_id = $3
           ORDER BY created_at DESC, id DESC
           LIMIT 1`,
          [input.companyId, poLine.product_id, purchaseOrder.site_id],
        );
        balance = balanceResult.rows[0]?.balance ?? 0;
      } else {
        balance = currentBalance;
      }

      if (poLine.is_serialized) {
        for (const unit of units) {
          const needsCorrection =
            poLine.category?.toUpperCase() === 'MOBILE' || Boolean(unit.imeiPrimary)
              ? !unit.imeiPrimary || !isValidImei15(unit.imeiPrimary)
              : false;
          const correctionReason = needsCorrection
            ? 'IMEI failed 15-digit check-digit validation'
            : null;
          const unitResult = await client.query(
            `INSERT INTO inventory_units (
               company_id, product_id, site_id, location_id,
               imei_primary, imei_secondary, serial_number, status,
               needs_correction, correction_reason, original_purchase_date,
               purchase_receipt_line_id
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'AVAILABLE', $8, $9, CURRENT_DATE, $10)
             RETURNING id, product_id AS "productId", imei_primary AS "imeiPrimary",
                       imei_secondary AS "imeiSecondary", serial_number AS "serialNumber",
                       status, needs_correction AS "needsCorrection"`,
            [
              input.companyId,
              poLine.product_id,
              purchaseOrder.site_id,
              locationId,
              unit.imeiPrimary ?? null,
              unit.imeiSecondary ?? null,
              unit.serialNumber ?? null,
              needsCorrection,
              correctionReason,
              receiptLineId,
            ],
          );
          const createdUnit = unitResult.rows[0] as ReceivedUnit;
          createdUnits.push(createdUnit);
          balance += 1;
          await client.query(
            `INSERT INTO stock_ledger (
               company_id, product_id, site_id, location_id, unit_id,
               txn_type, quantity_delta, running_balance, reason_code,
               reference_no, actor_user_id
             ) VALUES ($1, $2, $3, $4, $5, 'RECEIPT', 1, $6, 'PO_RECEIPT', $7, $8)`,
            [
              input.companyId,
              poLine.product_id,
              purchaseOrder.site_id,
              locationId,
              createdUnit.id,
              balance,
              purchaseOrder.po_number,
              input.userId,
            ],
          );
          await appendMovement(client, {
            companyId: input.companyId,
            siteId: purchaseOrder.site_id,
            locationId,
            productId: poLine.product_id,
            movementType: 'RECEIPT',
            stockStatus: 'SEALED',
            deltaQty: 1,
            unitId: createdUnit.id,
            actorUserId: input.userId,
            referenceType: 'PO_RECEIPT',
            referenceId: receiptId,
            notes: `Received against PO ${purchaseOrder.po_number}`,
          });
          await client.query(
            `INSERT INTO unit_history (
               company_id, unit_id, from_status, to_status, to_site_id, reason, actor_user_id
             ) VALUES ($1, $2, NULL, 'AVAILABLE', $3, $4, $5)`,
            [
              input.companyId,
              createdUnit.id,
              purchaseOrder.site_id,
              `Received against PO ${purchaseOrder.po_number}`,
              input.userId,
            ],
          );
        }
      } else {
        balance += receivedQuantity;
        await client.query(
          `INSERT INTO stock_ledger (
             company_id, product_id, site_id, location_id,
             txn_type, quantity_delta, running_balance, reason_code,
             reference_no, actor_user_id
           ) VALUES ($1, $2, $3, $4, 'RECEIPT', $5, $6, 'PO_RECEIPT', $7, $8)`,
          [
            input.companyId,
            poLine.product_id,
            purchaseOrder.site_id,
            locationId,
            receivedQuantity,
            balance,
            purchaseOrder.po_number,
            input.userId,
          ],
        );
        await appendMovement(client, {
          companyId: input.companyId,
          siteId: purchaseOrder.site_id,
          locationId,
          productId: poLine.product_id,
          movementType: 'RECEIPT',
          stockStatus: 'SEALED',
          deltaQty: receivedQuantity,
          actorUserId: input.userId,
          referenceType: 'PO_RECEIPT',
          referenceId: receiptId,
          notes: `Received against PO ${purchaseOrder.po_number}`,
        });
      }

      balances.set(balanceKey, balance);
      const totalReceivedQuantity = poLine.received_qty + receivedQuantity;
      await client.query('UPDATE po_lines SET received_qty = $1 WHERE id = $2', [
        totalReceivedQuantity,
        poLine.id,
      ]);
      responseLines.push({
        poLineId: poLine.id,
        receivedQuantity,
        totalReceivedQuantity,
      });
    }

    const fullyReceived = lineResult.rows.every((line) => {
      const receivedLine = receiptLines.find((receiptLine) => receiptLine.poLine.id === line.id);
      return line.received_qty + (receivedLine?.receivedQuantity ?? 0) >= line.ordered_qty;
    });
    const status = fullyReceived ? 'RECEIVED' : 'PARTIALLY_RECEIVED';
    await client.query('UPDATE purchase_orders SET status = $1 WHERE id = $2', [
      status,
      input.purchaseOrderId,
    ]);

    await client.query('COMMIT');
    transactionOpen = false;
    return {
      receiptId,
      purchaseOrderId: input.purchaseOrderId,
      status,
      locationId,
      lines: responseLines,
      units: createdUnits,
    };
  } catch (error) {
    if (transactionOpen) await client.query('ROLLBACK');
    if (
      error instanceof PurchaseOrderReceiptError
    ) {
      throw error;
    }
    if ((error as { code?: string })?.code === '23505') {
      throw new PurchaseOrderReceiptError('Serial or IMEI already exists in this company', 400);
    }
    throw error;
  } finally {
    client.release();
  }
}
