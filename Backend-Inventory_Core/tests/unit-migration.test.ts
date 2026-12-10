import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

describe('unit domain migration', () => {
  const db = new PGlite();
  const a = '00000000-0000-4000-8000-000000000001';
  const b = '00000000-0000-4000-8000-000000000002';
  const product = '00000000-0000-4000-8000-000000000003';
  const site = '00000000-0000-4000-8000-000000000004';
  const location = '00000000-0000-4000-8000-000000000005';
  const unit = '00000000-0000-4000-8000-000000000006';

  beforeAll(async () => {
    await db.exec(`
      CREATE TABLE products (id uuid PRIMARY KEY, company_id uuid NOT NULL, category text NOT NULL, is_serialized boolean NOT NULL);
      CREATE TABLE sites (id uuid PRIMARY KEY, company_id uuid NOT NULL);
      CREATE TABLE locations (id uuid PRIMARY KEY, company_id uuid NOT NULL, site_id uuid NOT NULL);
      CREATE TABLE inventory_units (
        id uuid PRIMARY KEY, company_id uuid NOT NULL, product_id uuid NOT NULL,
        site_id uuid, location_id uuid, imei_primary text, imei_secondary text,
        serial_number text, status text NOT NULL
      );
      CREATE TABLE unit_history (id uuid PRIMARY KEY, company_id uuid NOT NULL, unit_id uuid NOT NULL,
        from_status text, to_status text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
    `);
    await db.exec(readFileSync(resolve(process.cwd(), 'migrations', '010_unit_domain_guards.sql'), 'utf8'));
    await db.query('INSERT INTO products VALUES ($1, $2, $3, TRUE)', [product, a, 'Smartphone']);
    await db.query('INSERT INTO sites VALUES ($1, $2)', [site, a]);
    await db.query('INSERT INTO locations VALUES ($1, $2, $3)', [location, a, site]);
    await db.query(
      `INSERT INTO inventory_units (id, company_id, product_id, site_id, location_id, serial_number, status)
       VALUES ($1, $2, $3, $4, $5, 'Serial-123', 'AVAILABLE')`,
      [unit, a, product, site, location],
    );
  }, 30000);

  afterAll(async () => db.close());

  it('requires devices to be serialized', async () => {
    await expect(db.query('INSERT INTO products VALUES ($1, $2, $3, FALSE)', [
      '00000000-0000-4000-8000-000000000007', a, 'Laptop',
    ])).rejects.toThrow();
  });

  it('rejects duplicate identifiers across serial and IMEI columns', async () => {
    await expect(db.query(
      `INSERT INTO inventory_units (id, company_id, product_id, site_id, location_id, imei_primary, status)
       VALUES ($1, $2, $3, $4, $5, ' serial-123 ', 'AVAILABLE')`,
      ['00000000-0000-4000-8000-000000000008', a, product, site, location],
    )).rejects.toThrow(/already exists/);
  });

  it('rejects a location belonging to another tenant', async () => {
    await db.query('INSERT INTO sites VALUES ($1, $2)', ['00000000-0000-4000-8000-000000000009', b]);
    await expect(db.query('UPDATE inventory_units SET site_id = $1 WHERE id = $2', [
      '00000000-0000-4000-8000-000000000009', unit,
    ])).rejects.toThrow(/site must belong/);
  });

  it('requires a faulty unit to enter service before becoming available', async () => {
    await db.query("UPDATE inventory_units SET status = 'FAULTY' WHERE id = $1", [unit]);
    await expect(db.query("UPDATE inventory_units SET status = 'AVAILABLE' WHERE id = $1", [unit]))
      .rejects.toThrow(/through service/);
    await db.query("UPDATE inventory_units SET status = 'AT_SERVICE_CENTRE' WHERE id = $1", [unit]);
    await db.query("UPDATE inventory_units SET status = 'AVAILABLE' WHERE id = $1", [unit]);
  });
});
