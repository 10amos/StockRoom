-- Zenmark Digital Multi-Tenant Seed Data (Idempotent)
-- Seeds Zenmark Digital company, Central Store + 8 retail stores,
-- default site locations (MAIN-FLOOR, BACKROOM, QUARANTINE),
-- staff roles & role assignments, and sample products + item variants.

BEGIN;

-- 1. Company: Zenmark Digital
INSERT INTO companies (code, name, is_active)
VALUES ('ZENMARK', 'Zenmark Digital', TRUE)
ON CONFLICT (code) DO UPDATE
  SET name = EXCLUDED.name,
      is_active = TRUE;

-- 2. Sites: Central Store + 8 Retail Stores
WITH zenmark AS (
  SELECT id FROM companies WHERE code = 'ZENMARK'
),
site_seed(code, name, site_type, city) AS (
  VALUES
    ('CENTRAL-01', 'Zenmark Central Store', 'CENTRAL', 'Lagos'),
    ('STORE-01', 'Zenmark Ikeja City Mall', 'STORE', 'Lagos'),
    ('STORE-02', 'Zenmark Victoria Island', 'STORE', 'Lagos'),
    ('STORE-03', 'Zenmark Lekki Phase 1', 'STORE', 'Lagos'),
    ('STORE-04', 'Zenmark Surulere Plaza', 'STORE', 'Lagos'),
    ('STORE-05', 'Zenmark Abuja Wuse II', 'STORE', 'Abuja'),
    ('STORE-06', 'Zenmark Abuja Jabi Lake', 'STORE', 'Abuja'),
    ('STORE-07', 'Zenmark Port Harcourt GRA', 'STORE', 'Port Harcourt'),
    ('STORE-08', 'Zenmark Ibadan Palms', 'STORE', 'Ibadan')
)
INSERT INTO sites (company_id, code, name, site_type, city, is_active)
SELECT z.id, s.code, s.name, s.site_type, s.city, TRUE
FROM zenmark z
CROSS JOIN site_seed s
ON CONFLICT (company_id, code) DO UPDATE
  SET name = EXCLUDED.name,
      site_type = EXCLUDED.site_type,
      city = EXCLUDED.city,
      is_active = TRUE;

-- 3. Default Site Locations for every Zenmark Digital site
WITH zenmark AS (
  SELECT id FROM companies WHERE code = 'ZENMARK'
),
zenmark_sites AS (
  SELECT s.id AS site_id, s.company_id
  FROM sites s
  JOIN zenmark z ON z.id = s.company_id
),
location_seed(code, name, location_type, zone, is_default) AS (
  VALUES
    ('MAIN-FLOOR', 'Main Sales Floor', 'MAIN_FLOOR', 'FRONT', TRUE),
    ('BACKROOM', 'Backroom Storage', 'BACKROOM', 'REAR', FALSE),
    ('QUARANTINE', 'Quarantine & Service Hold', 'QUARANTINE', 'HOLD', FALSE)
)
INSERT INTO locations (company_id, site_id, code, name, location_type, zone, is_default, is_active)
SELECT zs.company_id, zs.site_id, l.code, l.name, l.location_type, l.zone, l.is_default, TRUE
FROM zenmark_sites zs
CROSS JOIN location_seed l
ON CONFLICT (company_id, site_id, code) DO UPDATE
  SET name = EXCLUDED.name,
      location_type = EXCLUDED.location_type,
      zone = EXCLUDED.zone,
      is_default = EXCLUDED.is_default,
      is_active = TRUE;

-- 4. Staff Roles for Zenmark Digital
WITH zenmark AS (
  SELECT id FROM companies WHERE code = 'ZENMARK'
),
role_seed(code, name, description) AS (
  VALUES
    ('ADMINISTRATOR', 'Administrator', 'Full tenant administration across all sites, users, and master data'),
    ('CENTRAL_STORE', 'Central Store', 'Central warehouse receiving, dispatch, and stock management'),
    ('STORE_MANAGER', 'Store Manager', 'Retail store operations, transfers, counts, and approvals'),
    ('STORE_STAFF', 'Store Staff', 'Point-of-sale lookup, receiving, and cycle count execution'),
    ('SERVICE_ADMIN', 'Service Admin', 'Faulty unit triage, service centre dispatch, and brand replacements'),
    ('VIEWER', 'Viewer', 'Read-only stock and unit history visibility')
)
INSERT INTO staff_roles (company_id, code, name, description, is_system, is_active)
SELECT z.id, r.code, r.name, r.description, TRUE, TRUE
FROM zenmark z
CROSS JOIN role_seed r
ON CONFLICT (company_id, code) DO UPDATE
  SET name = EXCLUDED.name,
      description = EXCLUDED.description,
      is_active = TRUE;

-- 5. Sample Zenmark Digital Users & Role Assignments (dev password: StockRoom@123)
WITH zenmark AS (
  SELECT id FROM companies WHERE code = 'ZENMARK'
),
user_seed(email, full_name, role) AS (
  VALUES
    ('admin@zenmarkdigital.com', 'Zenmark Administrator', 'ADMINISTRATOR'),
    ('central@zenmarkdigital.com', 'Zenmark Central Store Lead', 'CENTRAL_STORE'),
    ('manager.store01@zenmarkdigital.com', 'Ikeja Store Manager', 'STORE_MANAGER'),
    ('staff.store01@zenmarkdigital.com', 'Ikeja Store Associate', 'STORE_STAFF'),
    ('service@zenmarkdigital.com', 'Zenmark Service Admin', 'SERVICE_ADMIN'),
    ('viewer@zenmarkdigital.com', 'Zenmark Audit Viewer', 'VIEWER')
)
INSERT INTO users (company_id, email, full_name, password_hash, role, is_active)
SELECT z.id, u.email, u.full_name, '$2b$10$placeholderhashzenmarkdevonly', u.role, TRUE
FROM zenmark z
CROSS JOIN user_seed u
ON CONFLICT (company_id, email) DO UPDATE
  SET full_name = EXCLUDED.full_name,
      role = EXCLUDED.role,
      is_active = TRUE;

-- Assign store-scoped users to their respective sites in user_sites
WITH zenmark AS (
  SELECT id FROM companies WHERE code = 'ZENMARK'
),
user_site_map(email, site_code) AS (
  VALUES
    ('central@zenmarkdigital.com', 'CENTRAL-01'),
    ('manager.store01@zenmarkdigital.com', 'STORE-01'),
    ('staff.store01@zenmarkdigital.com', 'STORE-01')
)
INSERT INTO user_sites (user_id, site_id)
SELECT u.id, s.id
FROM zenmark z
JOIN user_site_map m ON TRUE
JOIN users u ON u.company_id = z.id AND LOWER(u.email) = LOWER(m.email)
JOIN sites s ON s.company_id = z.id AND s.code = m.site_code
ON CONFLICT (user_id, site_id) DO NOTHING;

-- Assign company-wide roles in staff_role_assignments
WITH zenmark AS (
  SELECT id FROM companies WHERE code = 'ZENMARK'
),
company_role_map(email, role_code) AS (
  VALUES
    ('admin@zenmarkdigital.com', 'ADMINISTRATOR'),
    ('service@zenmarkdigital.com', 'SERVICE_ADMIN'),
    ('viewer@zenmarkdigital.com', 'VIEWER')
)
INSERT INTO staff_role_assignments (company_id, user_id, staff_role_id, site_id)
SELECT z.id, u.id, sr.id, NULL
FROM zenmark z
JOIN company_role_map m ON TRUE
JOIN users u ON u.company_id = z.id AND LOWER(u.email) = LOWER(m.email)
JOIN staff_roles sr ON sr.company_id = z.id AND sr.code = m.role_code
ON CONFLICT DO NOTHING;

-- Assign site-scoped roles in staff_role_assignments
WITH zenmark AS (
  SELECT id FROM companies WHERE code = 'ZENMARK'
),
site_role_map(email, role_code, site_code) AS (
  VALUES
    ('central@zenmarkdigital.com', 'CENTRAL_STORE', 'CENTRAL-01'),
    ('manager.store01@zenmarkdigital.com', 'STORE_MANAGER', 'STORE-01'),
    ('staff.store01@zenmarkdigital.com', 'STORE_STAFF', 'STORE-01')
)
INSERT INTO staff_role_assignments (company_id, user_id, staff_role_id, site_id)
SELECT z.id, u.id, sr.id, s.id
FROM zenmark z
JOIN site_role_map m ON TRUE
JOIN users u ON u.company_id = z.id AND LOWER(u.email) = LOWER(m.email)
JOIN staff_roles sr ON sr.company_id = z.id AND sr.code = m.role_code
JOIN sites s ON s.company_id = z.id AND s.code = m.site_code
ON CONFLICT DO NOTHING;

-- 6. Sample Products & Item Variants for Zenmark Digital
WITH zenmark AS (
  SELECT id FROM companies WHERE code = 'ZENMARK'
),
product_seed(item_code, sku, brand, category, model_name, variant_spec, hsn_code, mrp, is_serialized) AS (
  VALUES
    ('ZEN-APL-IP15P-256-BLK', 'APL-IP15P-256-BLK', 'Apple', 'Smartphone', 'iPhone 15 Pro', '256GB Black Titanium', '85171300', 1199.00, TRUE),
    ('ZEN-APL-IP15P-512-NAT', 'APL-IP15P-512-NAT', 'Apple', 'Smartphone', 'iPhone 15 Pro', '512GB Natural Titanium', '85171300', 1399.00, TRUE),
    ('ZEN-SAM-S24U-256-GRY', 'SAM-S24U-256-GRY', 'Samsung', 'Smartphone', 'Galaxy S24 Ultra', '256GB Titanium Gray', '85171300', 1299.00, TRUE),
    ('ZEN-APL-MBA13M3-256-MDN', 'APL-MBA13M3-256-MDN', 'Apple', 'Laptop', 'MacBook Air 13 M3', '8GB/256GB Midnight', '84713010', 1099.00, TRUE),
    ('ZEN-ANK-USBC-20W-WHT', 'ANK-USBC-20W-WHT', 'Anker', 'Accessory', 'PowerPort III 20W', 'USB-C Wall Charger White', '85044090', 24.99, FALSE)
)
INSERT INTO products (company_id, item_code, sku, brand, category, model_name, variant_spec, hsn_code, mrp, is_serialized)
SELECT z.id, p.item_code, p.sku, p.brand, p.category, p.model_name, p.variant_spec, p.hsn_code, p.mrp, p.is_serialized
FROM zenmark z
CROSS JOIN product_seed p
ON CONFLICT (company_id, sku) DO UPDATE
  SET item_code = EXCLUDED.item_code,
      brand = EXCLUDED.brand,
      category = EXCLUDED.category,
      model_name = EXCLUDED.model_name,
      variant_spec = EXCLUDED.variant_spec,
      hsn_code = EXCLUDED.hsn_code,
      mrp = EXCLUDED.mrp,
      is_serialized = EXCLUDED.is_serialized;

WITH zenmark AS (
  SELECT id FROM companies WHERE code = 'ZENMARK'
),
variant_seed(item_code, sku, variant_name, color, storage_capacity, mrp, is_serialized) AS (
  VALUES
    ('ZEN-APL-IP15P-256-BLK', 'APL-IP15P-256-BLK', '256GB Black Titanium', 'Black Titanium', '256GB', 1199.00, TRUE),
    ('ZEN-APL-IP15P-512-NAT', 'APL-IP15P-512-NAT', '512GB Natural Titanium', 'Natural Titanium', '512GB', 1399.00, TRUE),
    ('ZEN-SAM-S24U-256-GRY', 'SAM-S24U-256-GRY', '256GB Titanium Gray', 'Titanium Gray', '256GB', 1299.00, TRUE),
    ('ZEN-APL-MBA13M3-256-MDN', 'APL-MBA13M3-256-MDN', '8GB/256GB Midnight', 'Midnight', '256GB', 1099.00, TRUE),
    ('ZEN-ANK-USBC-20W-WHT', 'ANK-USBC-20W-WHT', 'USB-C Wall Charger White', 'White', NULL, 24.99, FALSE)
)
INSERT INTO item_variants (company_id, product_id, item_code, sku, variant_name, color, storage_capacity, mrp, is_serialized, is_active)
SELECT z.id, p.id, v.item_code, v.sku, v.variant_name, v.color, v.storage_capacity, v.mrp, v.is_serialized, TRUE
FROM zenmark z
JOIN variant_seed v ON TRUE
JOIN products p ON p.company_id = z.id AND p.sku = v.sku
ON CONFLICT (company_id, item_code) DO UPDATE
  SET sku = EXCLUDED.sku,
      variant_name = EXCLUDED.variant_name,
      color = EXCLUDED.color,
      storage_capacity = EXCLUDED.storage_capacity,
      mrp = EXCLUDED.mrp,
      is_serialized = EXCLUDED.is_serialized,
      is_active = TRUE;

COMMIT;
