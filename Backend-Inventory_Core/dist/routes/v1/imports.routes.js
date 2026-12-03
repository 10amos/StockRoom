"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const node_crypto_1 = require("node:crypto");
const express_1 = require("express");
const multer_1 = __importDefault(require("multer"));
const XLSX = __importStar(require("xlsx"));
const db_1 = require("../../config/db");
const auth_1 = require("../../middleware/auth");
const imei_1 = require("../../utils/imei");
const socket_1 = require("../../realtime/socket");
const import_queue_1 = require("../../queues/import.queue");
const router = (0, express_1.Router)();
const SITE_COLUMNS = [
    'Q_HZ',
    'Q_AM',
    'Q_AL',
    'Q_GN',
    'Q_IN',
    'Q_MH',
    'Q_KN1',
    'Q_KN2',
    'Q_CS',
];
const DISPOSITIONS = [
    'LOADED',
    'LOADED_WITH_CORRECTION',
    'EXCLUDED',
];
const upload = (0, multer_1.default)({
    storage: multer_1.default.memoryStorage(),
    limits: { fileSize: 20 * 1024 * 1024, files: 1 },
});
const receiveWorkbook = (req, res, next) => {
    upload.single('file')(req, res, (error) => {
        if (!error) {
            next();
            return;
        }
        if (error instanceof multer_1.default.MulterError) {
            const status = error.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
            res.status(status).json({ error: `Workbook upload failed: ${error.message}` });
            return;
        }
        res.status(400).json({ error: 'Workbook upload failed' });
    });
};
class ExcludedRowError extends Error {
}
function cleanText(value) {
    return String(value ?? '').replace(/\s+/g, ' ').trim();
}
function titleCase(value) {
    return value
        .split(' ')
        .map((part) => part
        .split(/([/&-])/)
        .map((segment) => /^[/&-]$/.test(segment)
        ? segment
        : segment
            .toLowerCase()
            .replace(/^[a-z]/, (character) => character.toUpperCase()))
        .join(''))
        .join(' ');
}
const BRAND_ALIASES = {
    volt: 'Volta',
    volta: 'Volta',
    generi: 'Generic',
    generic: 'Generic',
};
const DISTRIBUTOR_ALIASES = {
    kma: 'Kanpur Mobile Agency',
    'kanpur mobile agency': 'Kanpur Mobile Agency',
};
function normalizeNamedValue(value, aliases) {
    if (!value)
        return '';
    return aliases[value.toLowerCase()] ?? titleCase(value);
}
function parseQuantity(value) {
    if (!value)
        return { quantity: 0, correction: null };
    const parsed = Number(value.replace(/[,\s₹]/g, ''));
    if (!Number.isFinite(parsed)) {
        return {
            quantity: 0,
            correction: `Unrecognized site quantity "${value}" was loaded as 0`,
        };
    }
    if (parsed < 0) {
        return {
            quantity: 0,
            correction: `Negative site quantity ${parsed} was clamped to 0`,
        };
    }
    if (!Number.isInteger(parsed)) {
        return {
            quantity: Math.trunc(parsed),
            correction: `Fractional site quantity ${parsed} was truncated to ${Math.trunc(parsed)}`,
        };
    }
    return { quantity: parsed, correction: null };
}
function parseMrp(value) {
    if (!value) {
        return { mrp: null, note: 'MRP is blank; price requires review' };
    }
    const parsed = Number(value.replace(/[,\s₹]/g, ''));
    if (!Number.isFinite(parsed) || parsed < 0) {
        return { mrp: null, note: `MRP "${value}" is invalid; price requires review` };
    }
    if (parsed === 0) {
        return { mrp: 0, note: 'MRP is zero; price requires review' };
    }
    return { mrp: parsed, note: null };
}
function normalizeCategory(rawCategory, model, hasSerials) {
    const key = rawCategory.toUpperCase().replace(/[\s_-]+/g, ' ').trim();
    const categoryMap = {
        ACCESSORY: 'ACCESSORY',
        ACCESSORIES: 'ACCESSORY',
        ACC: 'ACCESSORY',
        'SMART PHONE': 'MOBILE',
        SMARTPHONE: 'MOBILE',
        MOBILE: 'MOBILE',
        MOB: 'MOBILE',
        LAPTOP: 'LAPTOP',
        LAP: 'LAPTOP',
        TV: 'TELEVISION',
        'LED TV': 'TELEVISION',
        TELEVISION: 'TELEVISION',
    };
    const category = categoryMap[key];
    if (category) {
        return {
            category,
            note: cleanText(rawCategory).toUpperCase() === category
                ? null
                : `Category "${rawCategory}" normalized to ${category}`,
        };
    }
    const modelKey = model.toLowerCase();
    let inferred = 'ACCESSORY';
    if (/\blaptop\b|\bnotebook\b/.test(modelKey))
        inferred = 'LAPTOP';
    else if (/\b(tv|television|led)\b/.test(modelKey))
        inferred = 'TELEVISION';
    else if (/\b(phone|mobile|smartphone)\b/.test(modelKey) || hasSerials) {
        inferred = 'MOBILE';
    }
    const source = rawCategory || 'blank category';
    return {
        category: inferred,
        note: `Category "${source}" was unknown; inferred ${inferred}`,
    };
}
function parseDemoIndicator(value, sitesByCode) {
    if (!value || /^(0|N|NO|FALSE|NONE)$/i.test(value)) {
        return { indicated: false, quantity: 0, siteCode: null, note: null };
    }
    const siteMatch = value.match(/\bAT\s+([A-Z0-9_-]+)\b/i);
    const countMatch = value.match(/^\s*(\d+)/);
    const quantity = countMatch ? Math.max(1, Number(countMatch[1])) : 1;
    const siteCode = siteMatch?.[1]?.toUpperCase() ?? null;
    const resolvedSiteCode = siteCode
        ? [...sitesByCode.entries()].find(([, site]) => site.code.toUpperCase() === siteCode)?.[0] ??
            siteCode
        : null;
    const recognized = /^(Y|YES|TRUE|DEMO)$/i.test(value) || Boolean(countMatch);
    return {
        indicated: true,
        quantity,
        siteCode: resolvedSiteCode,
        note: recognized
            ? `DEMO indicator "${value}" flagged; demo stock is excluded from sellable stock`
            : `Unrecognized DEMO indicator "${value}" flagged for review; treated as one demo unit`,
    };
}
function makeRawPayload(headers, row) {
    const raw = {};
    headers.forEach((header, index) => {
        if (header)
            raw[header] = String(row[index] ?? '');
    });
    return raw;
}
function normalizeRow(headers, row, sitesByHeader, sitesByCode) {
    const raw = makeRawPayload(headers, row);
    const values = new Map(headers.map((header, index) => [header, cleanText(row[index])]));
    const notes = [];
    const model = cleanText(values.get('MODEL'));
    const rawBrand = cleanText(values.get('BRAND'));
    const rawBrandCell = raw.BRAND ?? '';
    if (!model)
        throw new ExcludedRowError('MODEL is blank');
    if (!rawBrand)
        throw new ExcludedRowError('BRAND is blank');
    const brand = normalizeNamedValue(rawBrand, BRAND_ALIASES);
    if (brand !== rawBrandCell) {
        notes.push(`BRAND normalized from "${rawBrandCell}" to "${brand}"`);
    }
    const rawDistributor = cleanText(values.get('DIST'));
    const rawDistributorCell = raw.DIST ?? '';
    const distributor = normalizeNamedValue(rawDistributor, DISTRIBUTOR_ALIASES);
    if (rawDistributor && distributor !== rawDistributorCell) {
        notes.push(`DIST normalized from "${rawDistributorCell}" to "${distributor}"`);
    }
    const serials = cleanText(values.get('SERIALS'))
        .split(/[\s,;\r\n]+/)
        .map((token) => token.trim())
        .filter(Boolean);
    const categoryResult = normalizeCategory(raw.CAT ?? '', model, serials.length > 0);
    if (categoryResult.note)
        notes.push(categoryResult.note);
    const quantities = [];
    for (const column of SITE_COLUMNS) {
        const rawQuantity = cleanText(values.get(column));
        const parsed = parseQuantity(rawQuantity);
        if (parsed.correction)
            notes.push(`${column}: ${parsed.correction}`);
        if (parsed.quantity === 0)
            continue;
        const site = sitesByHeader.get(column);
        if (!site) {
            throw new ExcludedRowError(`${column} has quantity ${parsed.quantity}, but no matching active site exists`);
        }
        quantities.push({ column, site, quantity: parsed.quantity });
    }
    const mrpResult = parseMrp(cleanText(values.get('MRP')));
    if (mrpResult.note)
        notes.push(mrpResult.note);
    const demo = parseDemoIndicator(cleanText(values.get('DEMO')), sitesByCode);
    if (demo.note)
        notes.push(demo.note);
    const serialized = categoryResult.category !== 'ACCESSORY' || serials.length > 0;
    const serialQuantity = quantities.reduce((total, entry) => total + entry.quantity, 0);
    if (serialized && serials.length !== serialQuantity) {
        notes.push(`SERIALS count (${serials.length}) differs from reported site quantity (${serialQuantity}); missing identifiers are quarantined and excess identifiers are quarantined`);
    }
    const normalizedMetadata = {
        brand,
        model,
        category: categoryResult.category,
        mrp: mrpResult.mrp,
        distributor,
        serialized,
        siteQuantities: quantities.map((entry) => ({
            siteCode: entry.site.code,
            quantity: entry.quantity,
        })),
        serialCount: serials.length,
        demo,
    };
    return {
        raw,
        rawPayload: { source: raw, normalized: normalizedMetadata },
        notes,
        brand,
        model,
        category: categoryResult.category,
        mrp: mrpResult.mrp,
        distributor,
        serialized,
        serials,
        quantities,
        demo,
    };
}
function getIdentifierCorrection(identifier) {
    if (/^\d{15}$/.test(identifier) && !(0, imei_1.isValidImei15)(identifier)) {
        return '15-digit IMEI failed Luhn check';
    }
    if (/^\d{14}$/.test(identifier) || /^\d{16}$/.test(identifier)) {
        return `Numeric IMEI-like identifier has non-standard ${identifier.length}-digit length`;
    }
    return null;
}
function makePlaceholderSerial(batchId, rowNumber, siteCode, sequence) {
    const suffix = (0, node_crypto_1.createHash)('sha256')
        .update(`${batchId}:${rowNumber}:${siteCode}:${sequence}`)
        .digest('hex')
        .slice(0, 10)
        .toUpperCase();
    const safeSite = siteCode.replace(/[^A-Z0-9]/gi, '').slice(0, 10);
    return `LEGACY-${safeSite}-${rowNumber}-${sequence}-${suffix}`;
}
async function insertUnit(client, input) {
    const result = await client.query(`INSERT INTO inventory_units (
       company_id, product_id, site_id, imei_primary, serial_number,
       status, needs_correction, correction_reason
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT DO NOTHING
     RETURNING id`, [
        input.companyId,
        input.productId,
        input.siteId,
        input.imeiPrimary ?? null,
        input.serialNumber ?? null,
        input.status,
        input.needsCorrection,
        input.correctionReason,
    ]);
    if (result.rowCount)
        return true;
    const fallback = await client.query(`INSERT INTO inventory_units (
       company_id, product_id, site_id, serial_number, status,
       needs_correction, correction_reason
     ) VALUES ($1, $2, $3, $4, $5, TRUE, $6)
     RETURNING id`, [
        input.companyId,
        input.productId,
        input.siteId,
        input.fallbackSerial,
        input.status,
        'Original legacy identifier duplicates an existing unit; identifier needs reconciliation',
    ]);
    if (!fallback.rowCount) {
        throw new Error('Unable to create a quarantined placeholder for duplicate legacy identifier');
    }
    return false;
}
async function appendOpeningLedger(client, input) {
    if (input.quantity <= 0)
        return;
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${input.companyId}:${input.productId}:${input.siteId}`]);
    const balanceResult = await client.query(`SELECT COALESCE(running_balance, 0)::int AS balance
     FROM stock_ledger
     WHERE company_id = $1 AND product_id = $2 AND site_id = $3
     ORDER BY created_at DESC, id DESC
     LIMIT 1 FOR UPDATE`, [input.companyId, input.productId, input.siteId]);
    const runningBalance = (balanceResult.rows[0]?.balance ?? 0) + input.quantity;
    await client.query(`INSERT INTO stock_ledger (
       company_id, product_id, site_id, txn_type, quantity_delta, running_balance,
       reason_code, notes, reference_no, actor_user_id, created_at
     ) VALUES ($1, $2, $3, 'OPENING_LOAD', $4, $5, 'LEGACY_IMPORT', $6, $7, $8, clock_timestamp())`, [
        input.companyId,
        input.productId,
        input.siteId,
        input.quantity,
        runningBalance,
        `Legacy import batch ${input.batchId}, data row ${input.rowNumber}`,
        input.fileName.slice(0, 100),
        input.actorUserId,
    ]);
}
async function getOrCreateProduct(client, input) {
    const found = await client.query(`SELECT id, is_serialized AS serialized
     FROM products
     WHERE company_id = $1 AND LOWER(brand) = LOWER($2)
       AND LOWER(model_name) = LOWER($3) AND category = $4
     ORDER BY created_at
     LIMIT 1 FOR UPDATE`, [input.companyId, input.brand, input.model, input.category]);
    if (found.rowCount) {
        return {
            id: found.rows[0].id,
            serialized: found.rows[0].serialized,
        };
    }
    const slug = (value) => value.toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 18);
    const skuDigest = (0, node_crypto_1.createHash)('sha256')
        .update(`${input.brand.toLowerCase()}|${input.model.toLowerCase()}|${input.category}`)
        .digest('hex')
        .slice(0, 12)
        .toUpperCase();
    const sku = `LEG-${slug(input.brand)}-${slug(input.model)}-${skuDigest}`.slice(0, 80);
    const inserted = await client.query(`INSERT INTO products (
       company_id, sku, brand, category, model_name, mrp, is_serialized
     ) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (company_id, sku) DO NOTHING
     RETURNING id, is_serialized AS serialized`, [
        input.companyId,
        sku,
        input.brand,
        input.category,
        input.model,
        input.mrp,
        input.serialized,
    ]);
    if (inserted.rowCount) {
        return { id: inserted.rows[0].id, serialized: inserted.rows[0].serialized };
    }
    const concurrent = await client.query(`SELECT id, is_serialized AS serialized
     FROM products WHERE company_id = $1 AND sku = $2`, [input.companyId, sku]);
    if (!concurrent.rowCount) {
        throw new Error('Unable to create or locate normalized legacy product');
    }
    return {
        id: concurrent.rows[0].id,
        serialized: concurrent.rows[0].serialized,
    };
}
async function importOneRow(client, input) {
    const raw = makeRawPayload(input.headers, input.row);
    let normalized;
    try {
        normalized = normalizeRow(input.headers, input.row, input.sitesByHeader, input.sitesByCode);
    }
    catch (error) {
        if (error instanceof ExcludedRowError) {
            return {
                disposition: 'EXCLUDED',
                notes: error.message,
                rawPayload: { source: raw },
            };
        }
        throw error;
    }
    const fallbackSite = normalized.quantities[0]?.site ?? input.fallbackSites[0];
    if (!fallbackSite && (normalized.serialized || normalized.demo.indicated)) {
        return {
            disposition: 'EXCLUDED',
            notes: 'No active site matches the workbook site columns; stock cannot be assigned',
            rawPayload: normalized.rawPayload,
        };
    }
    const product = await getOrCreateProduct(client, {
        companyId: input.companyId,
        brand: normalized.brand,
        model: normalized.model,
        category: normalized.category,
        mrp: normalized.mrp,
        serialized: normalized.serialized,
    });
    if (product.serialized !== normalized.serialized) {
        return {
            disposition: 'EXCLUDED',
            notes: 'Existing product serialization setting conflicts with the legacy row',
            rawPayload: normalized.rawPayload,
        };
    }
    if (normalized.serialized) {
        const countsBySite = new Map();
        const demoSite = (normalized.demo.siteCode
            ? input.sitesByCode.get(normalized.demo.siteCode.toUpperCase())
            : undefined) ??
            normalized.quantities.find((entry) => entry.quantity > 0)?.site ??
            fallbackSite;
        let remainingDemo = normalized.demo.quantity;
        let serialIndex = 0;
        let placeholderIndex = 0;
        for (const entry of normalized.quantities) {
            for (let unitIndex = 0; unitIndex < entry.quantity; unitIndex += 1) {
                const serial = normalized.serials[serialIndex];
                if (serial)
                    serialIndex += 1;
                const correction = serial ? getIdentifierCorrection(serial) : null;
                if (correction) {
                    normalized.notes.push(`${serial}: ${correction}; unit quarantined`);
                }
                const isDemo = entry.site.id === demoSite?.id && remainingDemo > 0;
                if (isDemo)
                    remainingDemo -= 1;
                const missingSerial = !serial;
                if (missingSerial) {
                    normalized.notes.push(`${entry.column}: missing serial identifier for reported unit ${unitIndex + 1}; generated quarantined placeholder`);
                }
                const fallbackSerial = makePlaceholderSerial(input.batchId, input.rowNumber, entry.site.code, placeholderIndex++);
                const isNumericImeiLike = Boolean(serial && /^\d{14,16}$/.test(serial));
                const inserted = await insertUnit(client, {
                    companyId: input.companyId,
                    productId: product.id,
                    siteId: entry.site.id,
                    status: isDemo ? 'DEMO' : 'SEALED',
                    imeiPrimary: isNumericImeiLike ? serial : null,
                    serialNumber: serial && !isNumericImeiLike ? serial : missingSerial ? fallbackSerial : null,
                    needsCorrection: Boolean(correction || missingSerial),
                    correctionReason: correction ?? (missingSerial ? 'Legacy row did not provide a serial identifier' : null),
                    fallbackSerial,
                });
                if (!inserted) {
                    normalized.notes.push(`${serial || fallbackSerial}: duplicate identifier; duplicate quarantined placeholder created`);
                }
                countsBySite.set(entry.site.id, (countsBySite.get(entry.site.id) ?? 0) + 1);
            }
        }
        if (serialIndex < normalized.serials.length) {
            if (!demoSite) {
                return {
                    disposition: 'EXCLUDED',
                    notes: 'Serial identifiers cannot be assigned because no active site is available',
                    rawPayload: normalized.rawPayload,
                };
            }
            while (serialIndex < normalized.serials.length) {
                const serial = normalized.serials[serialIndex];
                serialIndex += 1;
                const correction = getIdentifierCorrection(serial);
                normalized.notes.push(`${serial}: serial identifier exceeds reported site quantities and was quarantined${correction ? `; ${correction}` : ''}`);
                const fallbackSerial = makePlaceholderSerial(input.batchId, input.rowNumber, demoSite.code, placeholderIndex++);
                const isNumericImeiLike = /^\d{14,16}$/.test(serial);
                const inserted = await insertUnit(client, {
                    companyId: input.companyId,
                    productId: product.id,
                    siteId: demoSite.id,
                    status: 'SEALED',
                    imeiPrimary: isNumericImeiLike ? serial : null,
                    serialNumber: isNumericImeiLike ? null : serial,
                    needsCorrection: true,
                    correctionReason: correction ?? 'Identifier exceeds reported site quantity',
                    fallbackSerial,
                });
                if (!inserted) {
                    normalized.notes.push(`${serial}: duplicate identifier was also present in inventory`);
                }
                countsBySite.set(demoSite.id, (countsBySite.get(demoSite.id) ?? 0) + 1);
            }
        }
        if (remainingDemo > 0 && demoSite) {
            normalized.notes.push(`DEMO quantity exceeds the reported site quantity by ${remainingDemo}; added quarantined demo placeholder unit(s)`);
            for (let index = 0; index < remainingDemo; index += 1) {
                const fallbackSerial = makePlaceholderSerial(input.batchId, input.rowNumber, demoSite.code, placeholderIndex++);
                await insertUnit(client, {
                    companyId: input.companyId,
                    productId: product.id,
                    siteId: demoSite.id,
                    status: 'DEMO',
                    serialNumber: fallbackSerial,
                    needsCorrection: true,
                    correctionReason: 'DEMO indicator exceeds site quantity in legacy row',
                    fallbackSerial: `${fallbackSerial}-D`,
                });
                countsBySite.set(demoSite.id, (countsBySite.get(demoSite.id) ?? 0) + 1);
            }
        }
        for (const [siteId, count] of countsBySite) {
            await appendOpeningLedger(client, {
                companyId: input.companyId,
                productId: product.id,
                siteId,
                quantity: count,
                batchId: input.batchId,
                fileName: input.fileName,
                rowNumber: input.rowNumber,
                actorUserId: input.actorUserId,
            });
        }
    }
    else {
        let remainingDemo = normalized.demo.quantity;
        const demoSite = (normalized.demo.siteCode
            ? input.sitesByCode.get(normalized.demo.siteCode.toUpperCase())
            : undefined) ??
            normalized.quantities.find((entry) => entry.quantity > 0)?.site;
        for (const entry of normalized.quantities) {
            const demoDeduction = entry.site.id === demoSite?.id
                ? Math.min(entry.quantity, remainingDemo)
                : 0;
            remainingDemo -= demoDeduction;
            if (demoDeduction > 0) {
                normalized.notes.push(`${entry.column}: ${demoDeduction} demo unit(s) excluded from sellable accessory balance`);
            }
            await appendOpeningLedger(client, {
                companyId: input.companyId,
                productId: product.id,
                siteId: entry.site.id,
                quantity: entry.quantity - demoDeduction,
                batchId: input.batchId,
                fileName: input.fileName,
                rowNumber: input.rowNumber,
                actorUserId: input.actorUserId,
            });
        }
        if (remainingDemo > 0) {
            normalized.notes.push(`DEMO quantity exceeds the reported accessory quantity by ${remainingDemo}; no demo units were added to sellable stock`);
        }
    }
    const disposition = normalized.notes.length > 0 ? 'LOADED_WITH_CORRECTION' : 'LOADED';
    return {
        disposition,
        notes: normalized.notes.join('; '),
        rawPayload: normalized.rawPayload,
    };
}
function getHeaderIndex(headers) {
    return new Map(headers.map((header, index) => [header, index]));
}
const IMPORT_ROW_STATUSES = ['LOADED', 'CORRECTED', 'SKIPPED'];
const IMPORT_ROW_STATUS_FILTERS = {
    LOADED: 'LOADED',
    CORRECTED: 'CORRECTED',
    SKIPPED: 'SKIPPED',
    LOADED_WITH_CORRECTION: 'CORRECTED',
    EXCLUDED: 'SKIPPED',
};
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
router.post('/', auth_1.requireAuth, (0, auth_1.requireRoles)('ADMINISTRATOR', 'CENTRAL_STORE'), receiveWorkbook, async (req, res) => {
    const file = req.file;
    if (!file) {
        res.status(400).json({ error: 'Upload a spreadsheet in the "file" field' });
        return;
    }
    if (!/\.(xlsx|xls|csv)$/i.test(file.originalname)) {
        res.status(400).json({ error: 'Only .xlsx, .xls, and .csv imports are supported' });
        return;
    }
    const fileSha256 = (0, node_crypto_1.createHash)('sha256').update(file.buffer).digest('hex');
    const fileName = file.originalname.replace(/\\/g, '/').split('/').pop()?.slice(0, 255);
    if (!fileName) {
        res.status(400).json({ error: 'Uploaded file name is invalid' });
        return;
    }
    try {
        const inserted = await db_1.pgPool.query(`INSERT INTO import_batches (
           company_id, file_name, file_sha256, total_rows, created_by,
           uploaded_by_user_id, status, file_data
         ) VALUES ($1, $2, $3, 0, $4, $4, 'QUEUED', $5)
         ON CONFLICT (company_id, file_sha256) DO NOTHING
         RETURNING id, status, is_idempotent_replay`, [
            req.auth.companyId,
            fileName,
            fileSha256,
            req.auth.userId,
            file.buffer,
        ]);
        const duplicate = !inserted.rowCount;
        let batch = inserted.rows[0];
        if (duplicate) {
            const existing = await db_1.pgPool.query(`UPDATE import_batches
           SET is_idempotent_replay = TRUE
           WHERE company_id = $1 AND file_sha256 = $2
           RETURNING id, status, is_idempotent_replay`, [req.auth.companyId, fileSha256]);
            batch = existing.rows[0];
        }
        if (!batch) {
            throw new Error('Import batch could not be created or recovered');
        }
        if (duplicate && batch.status === 'FAILED') {
            const jobId = (0, import_queue_1.getImportJobId)(req.auth.companyId, fileSha256);
            const previousJob = await import_queue_1.importQueue.getJob(jobId);
            const previousState = previousJob ? await previousJob.getState() : null;
            if (!previousJob || previousState === 'failed') {
                if (previousJob)
                    await previousJob.remove();
                const retried = await db_1.pgPool.query(`UPDATE import_batches
             SET status = 'QUEUED', error_message = NULL, completed_at = NULL
             WHERE id = $1 AND company_id = $2 AND status = 'FAILED'
             RETURNING status`, [batch.id, req.auth.companyId]);
                if (retried.rowCount)
                    batch.status = retried.rows[0].status;
            }
        }
        if (batch.status === 'QUEUED') {
            try {
                await (0, import_queue_1.enqueueImport)(batch.id, req.auth.companyId, fileSha256);
            }
            catch (error) {
                const message = error instanceof Error ? error.message : 'Unable to enqueue import job';
                await db_1.pgPool.query(`UPDATE import_batches
             SET status = 'FAILED', error_message = $1, completed_at = NOW()
             WHERE id = $2 AND company_id = $3 AND status = 'QUEUED'`, [message.slice(0, 2000), batch.id, req.auth.companyId]);
                res.status(503).json({ error: 'Import was saved but could not be queued' });
                return;
            }
        }
        res.status(duplicate ? 200 : 202).json({
            batchId: batch.id,
            status: batch.status,
            duplicate,
            isIdempotentReplay: batch.is_idempotent_replay,
        });
    }
    catch (error) {
        res.status(500).json({
            error: error instanceof Error
                ? `Unable to create import batch: ${error.message}`
                : 'Unable to create import batch',
        });
    }
});
router.get('/:batchId', auth_1.requireAuth, async (req, res) => {
    const batchId = String(req.params.batchId);
    if (!UUID_PATTERN.test(batchId)) {
        res.status(404).json({ error: 'Import batch not found' });
        return;
    }
    try {
        const result = await db_1.pgPool.query(`SELECT id, file_name, file_sha256, status, total_rows, loaded_count,
              corrected_count, skipped_count, is_idempotent_replay,
              error_message, created_at, completed_at
       FROM import_batches
       WHERE id = $1 AND company_id = $2`, [batchId, req.auth.companyId]);
        if (!result.rowCount) {
            res.status(404).json({ error: 'Import batch not found' });
            return;
        }
        const batch = result.rows[0];
        res.json({
            batchId: batch.id,
            fileName: batch.file_name,
            fileSha256: batch.file_sha256,
            status: batch.status,
            totalRows: batch.total_rows,
            loadedCount: batch.loaded_count,
            correctedCount: batch.corrected_count,
            skippedCount: batch.skipped_count,
            isIdempotentReplay: batch.is_idempotent_replay,
            errorMessage: batch.error_message,
            createdAt: batch.created_at,
            completedAt: batch.completed_at,
            summary: {
                totalRows: batch.total_rows,
                loadedCount: batch.loaded_count,
                correctedCount: batch.corrected_count,
                skippedCount: batch.skipped_count,
            },
        });
    }
    catch (error) {
        res.status(500).json({
            error: error instanceof Error
                ? `Unable to read import batch: ${error.message}`
                : 'Unable to read import batch',
        });
    }
});
router.get('/:batchId/rows', auth_1.requireAuth, async (req, res) => {
    const batchId = String(req.params.batchId);
    if (!UUID_PATTERN.test(batchId)) {
        res.status(404).json({ error: 'Import batch not found' });
        return;
    }
    const requestedStatus = cleanText(req.query.status).toUpperCase();
    const status = requestedStatus
        ? IMPORT_ROW_STATUS_FILTERS[requestedStatus]
        : undefined;
    if (requestedStatus && !status) {
        res.status(400).json({
            error: `status must be one of ${[
                ...IMPORT_ROW_STATUSES,
                'LOADED_WITH_CORRECTION',
                'EXCLUDED',
            ].join(', ')}`,
        });
        return;
    }
    const page = Number(req.query.page ?? 1);
    const limit = Number(req.query.limit ?? 50);
    if (!Number.isInteger(page) || page < 1) {
        res.status(400).json({ error: 'page must be a positive integer' });
        return;
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
        res.status(400).json({ error: 'limit must be an integer between 1 and 200' });
        return;
    }
    try {
        const batchResult = await db_1.pgPool.query(`SELECT id, file_name, file_sha256, status, total_rows, loaded_count,
              corrected_count, skipped_count, excluded_count, is_idempotent_replay,
              created_at, completed_at
       FROM import_batches
       WHERE id = $1 AND company_id = $2`, [batchId, req.auth.companyId]);
        if (!batchResult.rowCount) {
            res.status(404).json({ error: 'Import batch not found' });
            return;
        }
        const values = [batchId, req.auth.companyId];
        const conditions = ['batch_id = $1', 'company_id = $2'];
        if (status) {
            values.push(status);
            conditions.push(`status = $${values.length}`);
        }
        const search = cleanText(req.query.search);
        if (search) {
            values.push(`%${search}%`);
            conditions.push(`(reason ILIKE $${values.length} OR raw_payload::text ILIKE $${values.length} OR normalized_payload::text ILIKE $${values.length})`);
        }
        const where = conditions.join(' AND ');
        const offset = (page - 1) * limit;
        const countResult = await db_1.pgPool.query(`SELECT COUNT(*)::int AS total
       FROM import_batch_rows
       WHERE ${where}`, values);
        const rowValues = [...values, limit, offset];
        const rowsResult = await db_1.pgPool.query(`SELECT id, row_number AS "rowNumber", row_key AS "rowKey", status,
              CASE status
                WHEN 'LOADED' THEN 'LOADED'
                WHEN 'CORRECTED' THEN 'LOADED_WITH_CORRECTION'
                ELSE 'EXCLUDED'
              END AS outcome,
              raw_payload AS "rawPayload",
              normalized_payload AS "normalizedPayload",
              reason, reason AS "detailReason", notes,
              item_variant_id AS "itemVariantId",
              unit_id AS "unitId", created_at AS "createdAt"
       FROM import_batch_rows
       WHERE ${where}
       ORDER BY row_number
       LIMIT $${rowValues.length - 1} OFFSET $${rowValues.length}`, rowValues);
        const batch = batchResult.rows[0];
        res.json({
            batch: {
                id: batch.id,
                sourceFilename: batch.file_name,
                fileSha256: batch.file_sha256,
                status: batch.status,
                totalRows: batch.total_rows,
                loadedCount: batch.loaded_count,
                correctedCount: batch.corrected_count,
                excludedCount: batch.excluded_count,
                skippedCount: batch.skipped_count,
                idempotentReplay: batch.is_idempotent_replay,
                createdAt: batch.created_at,
                completedAt: batch.completed_at,
            },
            rows: rowsResult.rows,
            pagination: {
                page,
                limit,
                total: countResult.rows[0].total,
                pageCount: Math.ceil(countResult.rows[0].total / limit),
            },
        });
    }
    catch (error) {
        res.status(500).json({
            error: error instanceof Error
                ? `Unable to read import rows: ${error.message}`
                : 'Unable to read import rows',
        });
    }
});
router.post('/legacy', auth_1.requireAuth, (0, auth_1.requireRoles)('ADMINISTRATOR', 'CENTRAL_STORE'), receiveWorkbook, async (req, res) => {
    const file = req.file;
    if (!file) {
        res.status(400).json({ error: 'Upload the workbook in the "file" field' });
        return;
    }
    if (!/\.xlsx$/i.test(file.originalname)) {
        res.status(400).json({ error: 'Only .xlsx workbooks are supported' });
        return;
    }
    let workbook;
    try {
        workbook = XLSX.read(file.buffer, { type: 'buffer', cellDates: false });
    }
    catch {
        res.status(400).json({ error: 'Uploaded file is not a readable .xlsx workbook' });
        return;
    }
    const sheet = workbook.Sheets.STOCK;
    if (!sheet) {
        res.status(400).json({ error: 'Workbook must contain a STOCK sheet' });
        return;
    }
    const sheetRows = XLSX.utils.sheet_to_json(sheet, {
        header: 1,
        raw: false,
        defval: '',
        blankrows: true,
    });
    const headerRow = sheetRows[0] ?? [];
    const headers = headerRow.map((header) => cleanText(header).toUpperCase());
    const headerIndex = getHeaderIndex(headers);
    const requiredHeaders = [
        'MODEL',
        'BRAND',
        'CAT',
        'MRP',
        'SERIALS',
        'DEMO',
        'DIST',
        ...SITE_COLUMNS,
    ];
    const missingHeaders = requiredHeaders.filter((header) => !headerIndex.has(header));
    if (missingHeaders.length > 0) {
        res.status(400).json({
            error: `STOCK sheet is missing required columns: ${missingHeaders.join(', ')}`,
        });
        return;
    }
    const dataRows = sheetRows.slice(1);
    while (dataRows.length > 0 &&
        dataRows[dataRows.length - 1].every((cell) => cleanText(cell) === '')) {
        dataRows.pop();
    }
    if (dataRows.length === 0) {
        res.status(400).json({ error: 'STOCK sheet contains no data rows' });
        return;
    }
    if (dataRows.length > 50000) {
        res.status(413).json({ error: 'STOCK sheet exceeds the 50,000 row import limit' });
        return;
    }
    const siteResult = await db_1.pgPool.query('SELECT id, code FROM sites WHERE company_id = $1 AND is_active = TRUE', [req.auth.companyId]);
    const companySites = siteResult.rows;
    const sitesByCode = new Map(companySites.map((site) => [site.code.toUpperCase(), site]));
    const sitesByHeader = new Map();
    for (const column of SITE_COLUMNS) {
        const siteCode = column.replace(/^Q_/, '');
        const site = sitesByCode.get(column) ?? sitesByCode.get(siteCode);
        if (site)
            sitesByHeader.set(column, site);
    }
    const fileSha256 = (0, node_crypto_1.createHash)('sha256').update(file.buffer).digest('hex');
    const client = await db_1.pgPool.connect();
    try {
        await client.query('BEGIN');
        const insertedBatch = await client.query(`INSERT INTO import_batches (
           company_id, file_name, file_sha256, total_rows, created_by,
           uploaded_by_user_id, status
         ) VALUES ($1, $2, $3, $4, $5, $5, 'PROCESSING')
         ON CONFLICT (company_id, file_sha256) DO NOTHING
         RETURNING id, file_name, file_sha256, total_rows, loaded_count,
                   corrected_count, excluded_count, skipped_count, status, created_at`, [
            req.auth.companyId,
            file.originalname.slice(0, 255),
            fileSha256,
            dataRows.length,
            req.auth.userId,
        ]);
        if (!insertedBatch.rowCount) {
            await client.query(`UPDATE import_batches
           SET is_idempotent_replay = TRUE
           WHERE company_id = $1 AND file_sha256 = $2`, [req.auth.companyId, fileSha256]);
            const existing = await client.query(`SELECT id, file_name, file_sha256, total_rows, loaded_count,
                  corrected_count, excluded_count, skipped_count, status,
                  is_idempotent_replay, created_at, completed_at
           FROM import_batches
           WHERE company_id = $1 AND file_sha256 = $2
           FOR UPDATE`, [req.auth.companyId, fileSha256]);
            await client.query('COMMIT');
            res.status(200).json({
                batch: existing.rows[0],
                alreadyImported: true,
            });
            return;
        }
        const batch = insertedBatch.rows[0];
        let loadedCount = 0;
        let correctedCount = 0;
        let excludedCount = 0;
        const sitesByCodeAndHeader = new Map(sitesByCode);
        for (const [header, site] of sitesByHeader) {
            sitesByCodeAndHeader.set(header.replace(/^Q_/, ''), site);
        }
        const fallbackSites = SITE_COLUMNS.map((column) => sitesByHeader.get(column)).filter((site) => Boolean(site));
        const normalizedHeaders = headers;
        for (let index = 0; index < dataRows.length; index += 1) {
            const rowNumber = index + 1;
            let result;
            await client.query('SAVEPOINT legacy_import_row');
            try {
                result = await importOneRow(client, {
                    companyId: req.auth.companyId,
                    batchId: batch.id,
                    fileName: file.originalname,
                    rowNumber,
                    actorUserId: req.auth.userId,
                    row: dataRows[index],
                    headers: normalizedHeaders,
                    sitesByHeader,
                    sitesByCode: sitesByCodeAndHeader,
                    fallbackSites,
                });
            }
            catch (error) {
                await client.query('ROLLBACK TO SAVEPOINT legacy_import_row');
                result = {
                    disposition: 'EXCLUDED',
                    notes: error instanceof Error
                        ? error.message
                        : 'Unexpected row processing error',
                    rawPayload: { source: makeRawPayload(headers, dataRows[index]) },
                };
            }
            await client.query(`INSERT INTO import_batch_rows (
             batch_id, company_id, row_number, disposition, status,
             notes, raw_payload, normalized_payload, reason
           ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $6)`, [
                batch.id,
                req.auth.companyId,
                rowNumber,
                result.disposition,
                result.disposition === 'LOADED'
                    ? 'LOADED'
                    : result.disposition === 'LOADED_WITH_CORRECTION'
                        ? 'CORRECTED'
                        : 'SKIPPED',
                result.notes,
                JSON.stringify(result.rawPayload),
                JSON.stringify(typeof result.rawPayload === 'object' &&
                    result.rawPayload !== null &&
                    'normalized' in result.rawPayload
                    ? result.rawPayload.normalized
                    : {}),
            ]);
            await client.query('RELEASE SAVEPOINT legacy_import_row');
            if (result.disposition === 'LOADED')
                loadedCount += 1;
            else if (result.disposition === 'LOADED_WITH_CORRECTION')
                correctedCount += 1;
            else
                excludedCount += 1;
        }
        if (loadedCount + correctedCount + excludedCount !== dataRows.length) {
            throw new Error('Import row accounting did not balance');
        }
        await client.query(`UPDATE import_batches
         SET loaded_count = $1, corrected_count = $2, excluded_count = $3,
             skipped_count = $3, status = 'COMPLETED', completed_at = NOW()
         WHERE id = $4`, [loadedCount, correctedCount, excludedCount, batch.id]);
        await client.query('COMMIT');
        (0, socket_1.emitStockUpdated)(req.auth.companyId, {
            source: 'legacy_import',
            batchId: batch.id,
            loadedCount,
            correctedCount,
            excludedCount,
        });
        res.status(201).json({
            batch: {
                ...batch,
                loaded_count: loadedCount,
                corrected_count: correctedCount,
                excluded_count: excludedCount,
            },
            alreadyImported: false,
        });
    }
    catch (error) {
        await client.query('ROLLBACK');
        res.status(500).json({
            error: error instanceof Error
                ? `Legacy import failed: ${error.message}`
                : 'Legacy import failed',
        });
    }
    finally {
        client.release();
    }
});
exports.default = router;
